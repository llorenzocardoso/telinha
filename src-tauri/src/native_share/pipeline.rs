//! Capture -> NV12 -> hardware H.264, all on the GPU.
//!
//! Windows Graphics Capture frames are converted (and letterboxed into a fixed encode size) by
//! the D3D11 video processor, then encoded by the hardware H.264 Media Foundation transform that
//! belongs to the same adapter. Encoded access units go to `on_frame`; nothing here touches the
//! network. The caller steers the encoder through [`Control`].

use super::geometry::{encode_size, letterbox, SourceId};
use super::preview::nv12_to_rgba;
use super::rates::Budget;
use std::collections::hash_map::Entry;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{sync_channel, TryRecvError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::core::Interface;
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{
    Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{HMODULE, HWND, RECT, TRUE, VARIANT_BOOL};
use windows::Win32::Graphics::Direct3D::*;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIDevice, IDXGIFactory1,
};
use windows::Win32::Graphics::Gdi::HMONITOR;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_MULTITHREADED};
use windows::Win32::System::Variant::{VARIANT, VARIANT_0_0, VT_BOOL, VT_UI4};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowPlacement, IsIconic, IsWindow, WINDOWPLACEMENT,
};

/// The size a minimized window has once restored. Windows reports a 160x28 stub while a window is
/// minimized (what alt-tabbing out of a fullscreen game does), and encoding at that size would
/// ruin the share. `None` for screens, for windows that are not minimized and for degenerate sizes.
pub fn restored_size_if_minimized(source: SourceId) -> Option<(u32, u32)> {
    let SourceId::Window(_) = source else {
        return None;
    };
    let window = HWND(source.handle() as *mut _);
    if !unsafe { IsIconic(window) }.as_bool() {
        return None;
    }
    let mut placement = WINDOWPLACEMENT {
        length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    unsafe { GetWindowPlacement(window, &mut placement) }.ok()?;
    let rect = placement.rcNormalPosition;
    let (width, height) = (
        (rect.right - rect.left).max(0) as u32,
        (rect.bottom - rect.top).max(0) as u32,
    );
    (width >= 40 && height >= 40).then_some((width, height))
}

/// Capture textures live in a ring so the encoder can still read one while capture fills another.
const RING: usize = 8;
/// How often the preview is refreshed, and how wide it is at most.
const PREVIEW_EVERY: Duration = Duration::from_millis(450);
const PREVIEW_WIDTH: u32 = 960;

/// A CPU-readable NV12 texture the size of the encode frame.
fn preview_staging(
    device: &ID3D11Device,
    width: u32,
    height: u32,
) -> Result<ID3D11Texture2D, String> {
    let desc = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_NV12,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_STAGING,
        BindFlags: 0,
        CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
        MiscFlags: 0,
    };
    let mut texture = None;
    ctx(
        unsafe { device.CreateTexture2D(&desc, None, Some(&mut texture)) },
        "textura da prévia",
    )?;
    some(texture, "textura da prévia ausente")
}

/// Copies one NV12 slot to the CPU and converts it for the screen.
fn read_preview(
    gpu: &Gpu,
    staging: &ID3D11Texture2D,
    source: &ID3D11Texture2D,
    width: u32,
    height: u32,
) -> Result<image::RgbaImage, String> {
    unsafe {
        gpu.context.CopyResource(staging, source);
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        ctx(
            gpu.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped)),
            "lendo a prévia",
        )?;
        let pitch = mapped.RowPitch as usize;
        // Luma plane, then the interleaved chroma plane right after it.
        let data =
            std::slice::from_raw_parts(mapped.pData as *const u8, pitch * height as usize * 3 / 2);
        let image = nv12_to_rgba(data, pitch, width, height, PREVIEW_WIDTH);
        gpu.context.Unmap(staging, 0);
        Ok(image)
    }
}

/// A static screen produces no capture frames; the last one is re-submitted at this interval so
/// the receiver keeps getting media (and loss recovery keeps working).
const KEEPALIVE: Duration = Duration::from_millis(500);

/// Capture buffers: two in flight, one being converted and one held for later.
const POOL_FRAMES: i32 = 4;
/// Right after a change the same picture is re-submitted sooner, a few times: each pass spends the
/// link time saved meanwhile (`rates::Budget`) on making it sharper.
const REFINE: Duration = Duration::from_millis(100);
const REFINE_PASSES: u32 = 5;
/// A gap this long between pictures counts as a pause: the next one may spend the savings.
const PAUSE: Duration = Duration::from_millis(100);

pub struct Options {
    pub source: SourceId,
    /// 0 = no limit.
    pub max_height: u32,
    pub fps: u32,
    /// Initial constant bitrate, bits per second.
    pub bitrate: u32,
}

/// Lock-free inputs for a running pipeline.
#[derive(Default)]
pub struct Control {
    pub stop: AtomicBool,
    /// Ends only the capture loop (a source switch); `stop` ends the whole share.
    pub restart: AtomicBool,
    /// 0 = nothing pending; otherwise the new constant bitrate in bits per second.
    pub bitrate: AtomicU32,
    pub keyframe: AtomicBool,
    /// Set by whoever shows the sharer's own preview; the pipeline then keeps `preview` fresh.
    pub preview_wanted: AtomicBool,
    /// The latest preview as a JPEG data URL: the frame the encoder was given, shrunk.
    pub preview: Mutex<Option<String>>,
}

pub struct Frame {
    /// Annex B access unit.
    pub data: Vec<u8>,
    pub key: bool,
    /// Capture -> encoded, milliseconds.
    pub latency_ms: f64,
}

pub struct Started {
    /// Fixed size of every encoded frame.
    pub width: u32,
    pub height: u32,
    pub encoder: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum End {
    Stopped,
    /// The window was closed or the display went away.
    SourceClosed,
}

fn ctx<T, E: std::fmt::Display>(result: Result<T, E>, what: &str) -> Result<T, String> {
    result.map_err(|err| format!("{what}: {err}"))
}

fn some<T>(value: Option<T>, what: &str) -> Result<T, String> {
    value.ok_or_else(|| what.to_string())
}

/// COM on this thread plus Media Foundation for the whole process.
///
/// Media Foundation is started once and never shut down: its work queues and the hardware
/// encoder's async events can still be draining when a pipeline ends, and shutting the platform
/// down underneath them crashes the next pipeline started in the same process.
struct MfGuard;

impl MfGuard {
    fn new() -> Result<Self, String> {
        static STARTED: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();
        // S_FALSE (already initialised on this thread) is a success.
        ctx(
            unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok(),
            "COM",
        )?;
        STARTED
            .get_or_init(|| {
                ctx(
                    unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL) },
                    "Media Foundation",
                )
            })
            .clone()?;
        Ok(Self)
    }
}

struct Gpu {
    vendor: u32,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
}

/// NVIDIA, then AMD, then Intel (same order as `gpu::gpu_encode_info`).
fn rank(vendor: u32) -> u8 {
    match vendor {
        0x10DE => 3,
        0x1002 => 2,
        0x8086 => 1,
        _ => 0,
    }
}

fn open_gpu() -> Result<Gpu, String> {
    let factory: IDXGIFactory1 = ctx(unsafe { CreateDXGIFactory1() }, "DXGI")?;
    let mut best: Option<(u8, IDXGIAdapter1, u32)> = None;
    for index in 0.. {
        let Ok(adapter) = (unsafe { factory.EnumAdapters1(index) }) else {
            break;
        };
        let desc = ctx(unsafe { adapter.GetDesc1() }, "adaptador de vídeo")?;
        let score = rank(desc.VendorId);
        if score > 0 && best.as_ref().is_none_or(|b| score > b.0) {
            best = Some((score, adapter, desc.VendorId));
        }
    }
    let (_, adapter, vendor) = some(best, "Nenhuma GPU compatível encontrada")?;

    let mut device = None;
    let mut context = None;
    ctx(
        unsafe {
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                Some(&[D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0]),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
        },
        "dispositivo D3D11",
    )?;
    let device: ID3D11Device = some(device, "dispositivo D3D11 ausente")?;
    let context = some(context, "contexto D3D11 ausente")?;
    // Capture callbacks and the encoder thread share the immediate context.
    if let Ok(multithread) = device.cast::<ID3D11Multithread>() {
        let _ = unsafe { multithread.SetMultithreadProtected(true) };
    }
    Ok(Gpu {
        vendor,
        device,
        context,
    })
}

fn variant_u32(value: u32) -> VARIANT {
    let mut variant: VARIANT = unsafe { std::mem::zeroed() };
    unsafe {
        let inner: &mut VARIANT_0_0 = &mut variant.Anonymous.Anonymous;
        inner.vt = VT_UI4;
        inner.Anonymous.ulVal = value;
    }
    variant
}

fn variant_bool(value: bool) -> VARIANT {
    let mut variant: VARIANT = unsafe { std::mem::zeroed() };
    unsafe {
        let inner: &mut VARIANT_0_0 = &mut variant.Anonymous.Anonymous;
        inner.vt = VT_BOOL;
        inner.Anonymous.boolVal = VARIANT_BOOL(if value { -1 } else { 0 });
    }
    variant
}

struct Encoder {
    transform: IMFTransform,
    events: IMFMediaEventGenerator,
    codec: Option<ICodecAPI>,
    name: String,
}

/// Opens the hardware H.264 encoder that belongs to the capture adapter.
fn open_encoder(
    gpu: &Gpu,
    width: u32,
    height: u32,
    fps: u32,
    bitrate: u32,
) -> Result<Encoder, String> {
    unsafe {
        let info = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: MFVideoFormat_H264,
        };
        let mut activates: *mut Option<IMFActivate> = std::ptr::null_mut();
        let mut count = 0u32;
        ctx(
            MFTEnumEx(
                MFT_CATEGORY_VIDEO_ENCODER,
                MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                None,
                Some(&info),
                &mut activates,
                &mut count,
            ),
            "listando codificadores",
        )?;
        if count == 0 || activates.is_null() {
            return Err("Nenhum codificador H.264 por hardware".into());
        }

        // The first hardware MFT may belong to another GPU; match by vendor id.
        let wanted = format!("VEN_{:04X}", gpu.vendor);
        let mut chosen: Option<(IMFActivate, String)> = None;
        for activate in std::slice::from_raw_parts(activates, count as usize)
            .iter()
            .flatten()
        {
            let mut vendor_buf = [0u16; 32];
            let mut vendor_len = 0u32;
            let _ = activate.GetString(
                &MFT_ENUM_HARDWARE_VENDOR_ID_Attribute,
                &mut vendor_buf,
                Some(&mut vendor_len),
            );
            let vendor = String::from_utf16_lossy(&vendor_buf[..vendor_len as usize]);
            if chosen.is_none() && vendor.eq_ignore_ascii_case(&wanted) {
                let mut name_buf = [0u16; 128];
                let mut name_len = 0u32;
                let _ = activate.GetString(
                    &MFT_FRIENDLY_NAME_Attribute,
                    &mut name_buf,
                    Some(&mut name_len),
                );
                let name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
                chosen = Some((activate.clone(), name));
            }
        }
        let (activate, name) = match chosen {
            Some(found) => found,
            None => {
                release_activates(activates, count);
                return Err("O codificador H.264 não é da GPU de captura".into());
            }
        };
        let transform: Result<IMFTransform, _> = activate.ActivateObject();
        release_activates(activates, count);
        let transform = ctx(transform, "abrindo o codificador")?;

        let attrs = ctx(transform.GetAttributes(), "atributos do codificador")?;
        ctx(
            attrs.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1),
            "desbloqueando o codificador",
        )?;
        ctx(attrs.SetUINT32(&MF_LOW_LATENCY, 1), "baixa latência")?;

        let mut token = 0u32;
        let mut manager: Option<IMFDXGIDeviceManager> = None;
        ctx(
            MFCreateDXGIDeviceManager(&mut token, &mut manager),
            "gerenciador DXGI",
        )?;
        let manager = some(manager, "gerenciador DXGI ausente")?;
        ctx(manager.ResetDevice(&gpu.device, token), "gerenciador DXGI")?;
        ctx(
            transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize),
            "ligando o codificador à GPU",
        )?;

        // Rate control and GOP must be set before the media types; afterwards the encoder
        // ignores the GOP length and emits a full keyframe about once a second.
        let codec = transform.cast::<ICodecAPI>().ok();
        if let Some(codec) = &codec {
            let set = |guid: &windows::core::GUID, value: VARIANT| {
                let _ = codec.SetValue(guid, &value);
            };
            set(
                &CODECAPI_AVEncCommonRateControlMode,
                variant_u32(eAVEncCommonRateControlMode_CBR.0 as u32),
            );
            set(&CODECAPI_AVEncCommonMeanBitRate, variant_u32(bitrate));
            // One frame of buffer. By default the encoder spends over a second of the link on a
            // single keyframe or page change, and the viewer waits for it. Only works set here.
            set(
                &CODECAPI_AVEncCommonBufferSize,
                variant_u32(bitrate / fps.max(1)),
            );
            set(&CODECAPI_AVEncMPVGOPSize, variant_u32(fps.max(1) * 60));
            set(&CODECAPI_AVEncMPVDefaultBPictureCount, variant_u32(0));
            set(&CODECAPI_AVLowLatencyMode, variant_bool(true));
        }

        let pack = |a: u32, b: u32| (u64::from(a) << 32) | u64::from(b);
        let progressive = MFVideoInterlace_Progressive.0 as u32;
        let out_type = ctx(MFCreateMediaType(), "tipo de saída")?;
        out_type
            .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
            .and_then(|_| out_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264))
            .and_then(|_| out_type.SetUINT32(&MF_MT_AVG_BITRATE, bitrate))
            .and_then(|_| out_type.SetUINT64(&MF_MT_FRAME_SIZE, pack(width, height)))
            .and_then(|_| out_type.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)))
            .and_then(|_| out_type.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)))
            .and_then(|_| out_type.SetUINT32(&MF_MT_INTERLACE_MODE, progressive))
            .and_then(|_| {
                out_type.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32)
            })
            .map_err(|e| format!("tipo de saída: {e}"))?;
        ctx(
            transform.SetOutputType(0, &out_type, 0),
            "formato de saída H.264",
        )?;

        let mut input_set = false;
        for index in 0.. {
            let Ok(available) = transform.GetInputAvailableType(0, index) else {
                break;
            };
            if available.GetGUID(&MF_MT_SUBTYPE) == Ok(MFVideoFormat_NV12) {
                available
                    .SetUINT64(&MF_MT_FRAME_SIZE, pack(width, height))
                    .and_then(|_| available.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)))
                    .and_then(|_| available.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)))
                    .and_then(|_| available.SetUINT32(&MF_MT_INTERLACE_MODE, progressive))
                    .map_err(|e| format!("tipo de entrada: {e}"))?;
                ctx(
                    transform.SetInputType(0, &available, 0),
                    "formato de entrada NV12",
                )?;
                input_set = true;
                break;
            }
        }
        if !input_set {
            return Err("O codificador não aceita NV12".into());
        }

        ctx(
            transform.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0),
            "iniciando o codificador",
        )?;
        ctx(
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0),
            "iniciando o codificador",
        )?;
        ctx(
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0),
            "iniciando o codificador",
        )?;
        let events: IMFMediaEventGenerator = ctx(transform.cast(), "eventos do codificador")?;
        Ok(Encoder {
            transform,
            events,
            codec,
            name,
        })
    }
}

/// Releases the activate array returned by `MFTEnumEx`.
unsafe fn release_activates(activates: *mut Option<IMFActivate>, count: u32) {
    for activate in std::slice::from_raw_parts_mut(activates, count as usize) {
        std::ptr::drop_in_place(activate);
    }
    CoTaskMemFree(Some(activates as *const _));
}

/// Brings the encoder to `wanted`, when it is not there yet.
fn set_bitrate(encoder: &Encoder, wanted: u32, applied: &mut u32) {
    let Some(codec) = &encoder.codec else {
        return;
    };
    if wanted != *applied {
        let value = variant_u32(wanted);
        if unsafe { codec.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &value) }.is_ok() {
            *applied = wanted;
        }
    }
}

fn serve_keyframe_request(encoder: &Encoder, control: &Control) {
    let Some(codec) = &encoder.codec else {
        return;
    };
    if control.keyframe.swap(false, Ordering::Relaxed) {
        let value = variant_u32(1);
        let _ = unsafe { codec.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &value) };
    }
}

pub struct EncoderProbe {
    pub vendor: String,
    pub name: String,
}

/// Whether capture + hardware encoding can run here, without capturing anything.
pub fn probe() -> Result<EncoderProbe, String> {
    let _mf = MfGuard::new()?;
    let gpu = open_gpu()?;
    let encoder = open_encoder(&gpu, 1280, 720, 30, 4_000_000)?;
    let vendor = match gpu.vendor {
        0x10DE => "nvidia",
        0x1002 => "amd",
        _ => "intel",
    };
    Ok(EncoderProbe {
        vendor: vendor.into(),
        name: encoder.name,
    })
}

fn create_item(source: SourceId) -> Result<GraphicsCaptureItem, String> {
    let interop = ctx(
        windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>(),
        "captura do Windows",
    )?;
    match source {
        SourceId::Screen(_) => {
            let monitor = HMONITOR(source.handle() as *mut _);
            ctx(
                unsafe { interop.CreateForMonitor(monitor) },
                "capturando a tela",
            )
        }
        SourceId::Window(_) => {
            let window = HWND(source.handle() as *mut _);
            if !unsafe { IsWindow(Some(window)) }.as_bool() {
                return Err("A janela não existe mais".into());
            }
            ctx(
                unsafe { interop.CreateForWindow(window) },
                "capturando a janela",
            )
        }
    }
}

/// The WinRT Direct3D device wrapper is free-threaded (WGC calls back on pool threads) but the
/// bindings do not mark it `Send`.
struct Agile<T>(T);

unsafe impl<T> Send for Agile<T> {}
unsafe impl<T> Sync for Agile<T> {}

impl<T> Agile<T> {
    fn get(&self) -> &T {
        &self.0
    }
}

struct CaptureState {
    next_slot: usize,
    last_time: Option<i64>,
    pool_size: SizeInt32,
    content: (u32, u32),
    views: HashMap<usize, ID3D11VideoProcessorInputView>,
    /// The newest picture that could not go out when it arrived (see `flush_after`).
    held: Option<(Direct3D11CaptureFrame, Instant)>,
}

struct Queued {
    slot: usize,
    arrived: Instant,
}

/// Runs until `control.stop` is set or the source closes. Blocks the calling thread.
pub fn run(
    opts: Options,
    control: Arc<Control>,
    on_started: impl FnOnce(Started),
    mut on_frame: impl FnMut(Frame),
) -> Result<End, String> {
    let fps = opts.fps.clamp(1, 120);
    let _mf = MfGuard::new()?;
    let gpu = open_gpu()?;
    let dxgi: IDXGIDevice = ctx(gpu.device.cast(), "DXGI")?;
    let winrt_device: IDirect3DDevice = ctx(
        unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }.and_then(|d| d.cast()),
        "dispositivo de captura",
    )?;

    let item = create_item(opts.source)?;
    let size = ctx(item.Size(), "tamanho da fonte")?;
    let (src_w, src_h) = restored_size_if_minimized(opts.source)
        .unwrap_or((size.Width.max(2) as u32, size.Height.max(2) as u32));
    let (dst_w, dst_h) = encode_size(src_w, src_h, opts.max_height);

    // --- video processor: BGRA (any size) -> letterboxed NV12 (fixed size) ---------------------
    let video_device: ID3D11VideoDevice = ctx(gpu.device.cast(), "vídeo D3D11")?;
    let video_context: ID3D11VideoContext = ctx(gpu.context.cast(), "vídeo D3D11")?;
    let content_desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
        InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
        InputFrameRate: DXGI_RATIONAL {
            Numerator: fps,
            Denominator: 1,
        },
        InputWidth: src_w,
        InputHeight: src_h,
        OutputFrameRate: DXGI_RATIONAL {
            Numerator: fps,
            Denominator: 1,
        },
        OutputWidth: dst_w,
        OutputHeight: dst_h,
        Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
    };
    let enumerator = ctx(
        unsafe { video_device.CreateVideoProcessorEnumerator(&content_desc) },
        "conversor de vídeo",
    )?;
    let processor = ctx(
        unsafe { video_device.CreateVideoProcessor(&enumerator, 0) },
        "conversor de vídeo",
    )?;
    unsafe {
        // Input: full-range RGB. Output: BT.709, limited range.
        let input_cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE { _bitfield: 0 };
        let output_cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE {
            _bitfield: (1 << 2) | (1 << 4),
        };
        video_context.VideoProcessorSetStreamColorSpace(&processor, 0, &input_cs);
        video_context.VideoProcessorSetOutputColorSpace(&processor, &output_cs);
        let black = D3D11_VIDEO_COLOR {
            Anonymous: D3D11_VIDEO_COLOR_0 {
                RGBA: D3D11_VIDEO_COLOR_RGBA {
                    R: 0.0,
                    G: 0.0,
                    B: 0.0,
                    A: 1.0,
                },
            },
        };
        video_context.VideoProcessorSetOutputBackgroundColor(&processor, false, &black);
        let frame_rect = RECT {
            left: 0,
            top: 0,
            right: dst_w as i32,
            bottom: dst_h as i32,
        };
        video_context.VideoProcessorSetOutputTargetRect(&processor, true, Some(&frame_rect));
    }

    let nv12_desc = D3D11_TEXTURE2D_DESC {
        Width: dst_w,
        Height: dst_h,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_NV12,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_DEFAULT,
        BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
        CPUAccessFlags: 0,
        MiscFlags: 0,
    };
    let mut nv12: Vec<(ID3D11Texture2D, ID3D11VideoProcessorOutputView)> = Vec::new();
    for _ in 0..RING {
        let mut texture = None;
        ctx(
            unsafe {
                gpu.device
                    .CreateTexture2D(&nv12_desc, None, Some(&mut texture))
            },
            "textura NV12",
        )?;
        let texture: ID3D11Texture2D = some(texture, "textura NV12 ausente")?;
        let view_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
            ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
            Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
            },
        };
        let mut view = None;
        ctx(
            unsafe {
                video_device.CreateVideoProcessorOutputView(
                    &texture,
                    &enumerator,
                    &view_desc,
                    Some(&mut view),
                )
            },
            "visão NV12",
        )?;
        nv12.push((texture, some(view, "visão NV12 ausente")?));
    }
    let nv12 = Arc::new(nv12);

    let encoder = open_encoder(&gpu, dst_w, dst_h, fps, opts.bitrate)?;
    on_started(Started {
        width: dst_w,
        height: dst_h,
        encoder: encoder.name.clone(),
    });

    // --- capture: every WGC frame is converted into a free NV12 slot --------------------------
    let closed = Arc::new(AtomicBool::new(false));
    let (tx, rx) = sync_channel::<Queued>(3);
    let pool = ctx(
        Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            POOL_FRAMES,
            size,
        ),
        "fila de captura",
    )?;
    let min_interval = (10_000_000f64 / f64::from(fps) * 0.92) as i64;
    let state = Mutex::new(CaptureState {
        next_slot: 0,
        last_time: None,
        pool_size: size,
        content: (src_w, src_h),
        views: HashMap::new(),
        held: None,
    });
    // A monitor faster than the share delivers pictures between two of ours. They are held, not
    // thrown away: when the screen stops right there, that picture is the one everybody must end on.
    let flush_after = Duration::from_secs_f64(1.5 / f64::from(fps));
    let convert = {
        let nv12 = nv12.clone();
        let (video_device, video_context) = (video_device.clone(), video_context.clone());
        let (enumerator, processor) = (enumerator.clone(), processor.clone());
        let winrt_device = Agile(winrt_device.clone());
        Arc::new(Agile(
            move |pool: &Direct3D11CaptureFramePool, flush: bool| -> windows::core::Result<()> {
                loop {
                    let mut st = state.lock().unwrap();
                    let frame = if flush {
                        match st.held.take_if(|(_, at)| at.elapsed() >= flush_after) {
                            Some((frame, _)) => frame,
                            None => return Ok(()),
                        }
                    } else {
                        match pool.TryGetNextFrame() {
                            Ok(frame) => frame,
                            Err(_) => return Ok(()),
                        }
                    };
                    let time = frame.SystemRelativeTime()?.Duration;
                    if !flush && st.last_time.is_some_and(|last| time - last < min_interval) {
                        st.held = Some((frame, Instant::now())); // decimate to the target fps
                        continue;
                    }
                    st.held = None;
                    let content = frame.ContentSize()?;
                    let (cw, ch) = (content.Width.max(2) as u32, content.Height.max(2) as u32);
                    if (cw, ch) != st.content {
                        st.content = (cw, ch);
                    }
                    let (x, y, w, h) = letterbox(cw, ch, dst_w, dst_h);
                    let surface = frame.Surface()?;
                    let access: IDirect3DDxgiInterfaceAccess = surface.cast()?;
                    let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
                    let key = texture.as_raw() as usize;
                    let input = match st.views.entry(key) {
                        Entry::Occupied(entry) => entry.get().clone(),
                        Entry::Vacant(entry) => {
                            let desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                                FourCC: 0,
                                ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                                Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                                    Texture2D: D3D11_TEX2D_VPIV {
                                        MipSlice: 0,
                                        ArraySlice: 0,
                                    },
                                },
                            };
                            let mut view = None;
                            unsafe {
                                video_device.CreateVideoProcessorInputView(
                                    &texture,
                                    &enumerator,
                                    &desc,
                                    Some(&mut view),
                                )?
                            };
                            let Some(view) = view else {
                                continue;
                            };
                            entry.insert(view).clone()
                        }
                    };
                    let source_rect = RECT {
                        left: 0,
                        top: 0,
                        right: cw as i32,
                        bottom: ch as i32,
                    };
                    let dest_rect = RECT {
                        left: x as i32,
                        top: y as i32,
                        right: (x + w) as i32,
                        bottom: (y + h) as i32,
                    };
                    let slot = st.next_slot;
                    let stream = D3D11_VIDEO_PROCESSOR_STREAM {
                        Enable: TRUE,
                        OutputIndex: 0,
                        InputFrameOrField: 0,
                        PastFrames: 0,
                        FutureFrames: 0,
                        ppPastSurfaces: std::ptr::null_mut(),
                        pInputSurface: std::mem::ManuallyDrop::new(Some(input)),
                        ppFutureSurfaces: std::ptr::null_mut(),
                        ppPastSurfacesRight: std::ptr::null_mut(),
                        pInputSurfaceRight: std::mem::ManuallyDrop::new(None),
                        ppFutureSurfacesRight: std::ptr::null_mut(),
                    };
                    let blt = unsafe {
                        video_context.VideoProcessorSetStreamSourceRect(
                            &processor,
                            0,
                            true,
                            Some(&source_rect),
                        );
                        video_context.VideoProcessorSetStreamDestRect(
                            &processor,
                            0,
                            true,
                            Some(&dest_rect),
                        );
                        video_context.VideoProcessorBlt(&processor, &nv12[slot].1, 0, &[stream])
                    };
                    if blt.is_ok()
                        && tx
                            .try_send(Queued {
                                slot,
                                arrived: Instant::now(),
                            })
                            .is_ok()
                    {
                        st.next_slot = (slot + 1) % RING;
                        st.last_time = Some(time);
                    } else if blt.is_ok() {
                        // The encoder is behind; try this one again if nothing newer comes.
                        st.held = Some((frame.clone(), Instant::now()));
                    }
                    // The pool's buffers follow the content; grow or shrink them after use.
                    if content.Width != st.pool_size.Width || content.Height != st.pool_size.Height
                    {
                        st.pool_size = content;
                        st.views.clear();
                        st.held = None;
                        drop(frame);
                        let _ = pool.Recreate(
                            winrt_device.get(),
                            DirectXPixelFormat::B8G8R8A8UIntNormalized,
                            POOL_FRAMES,
                            content,
                        );
                        return Ok(());
                    }
                }
            },
        ))
    };
    let frame_token = {
        let convert = convert.clone();
        ctx(
            pool.FrameArrived(&TypedEventHandler::<
                Direct3D11CaptureFramePool,
                windows::core::IInspectable,
            >::new(move |pool, _| match pool.as_ref() {
                Some(pool) => (convert.get())(pool, false),
                None => Ok(()),
            })),
            "eventos de captura",
        )?
    };
    let closed_token = {
        let closed = closed.clone();
        ctx(
            item.Closed(&TypedEventHandler::<
                GraphicsCaptureItem,
                windows::core::IInspectable,
            >::new(move |_, _| {
                closed.store(true, Ordering::Relaxed);
                Ok(())
            })),
            "eventos da fonte",
        )?
    };
    let session: GraphicsCaptureSession =
        ctx(pool.CreateCaptureSession(&item), "sessão de captura")?;
    // No yellow border where the OS allows it; the cursor is part of the share.
    let _ = session.SetIsBorderRequired(false);
    ctx(session.SetIsCursorCaptureEnabled(true), "cursor")?;
    ctx(session.StartCapture(), "iniciando a captura")?;

    // --- encoder loop ---------------------------------------------------------------------------
    let frame_duration = 10_000_000 / i64::from(fps);
    let mut need_input = 0u32;
    let mut inflight: VecDeque<Instant> = VecDeque::new();
    let mut applied_bitrate = opts.bitrate;
    let mut link = opts.bitrate;
    let mut budget = Budget::new(link);
    let mut last_budget = Instant::now();
    let mut last_slot: Option<usize> = None;
    let mut passes = 0u32;
    let mut last_input = Instant::now();
    let mut sample_time = 0i64;
    let mut last_alive_check = Instant::now();
    let mut preview_texture: Option<ID3D11Texture2D> = None;
    let mut preview_failed = false;
    let mut last_preview: Option<Instant> = None;
    let mut result: Result<(), String> = Ok(());
    'run: while !control.stop.load(Ordering::Relaxed)
        && !control.restart.load(Ordering::Relaxed)
        && !closed.load(Ordering::Relaxed)
    {
        match control.bitrate.load(Ordering::Relaxed) {
            0 => {}
            wanted => link = wanted,
        }
        budget.elapsed(link, last_budget.elapsed().as_secs_f64());
        last_budget = Instant::now();
        serve_keyframe_request(&encoder, &control);
        let mut progressed = false;

        // The Closed event is not always raised for windows; check the handle as well.
        if let SourceId::Window(_) = opts.source {
            if last_alive_check.elapsed() >= Duration::from_millis(250) {
                last_alive_check = Instant::now();
                let window = HWND(opts.source.handle() as *mut _);
                if !unsafe { IsWindow(Some(window)) }.as_bool() {
                    closed.store(true, Ordering::Relaxed);
                    break;
                }
            }
        }

        // Drain encoder events: input requests and finished access units.
        while let Ok(event) = unsafe { encoder.events.GetEvent(MF_EVENT_FLAG_NO_WAIT) } {
            progressed = true;
            let kind = match unsafe { event.GetType() } {
                Ok(kind) => kind,
                Err(e) => {
                    result = Err(format!("evento do codificador: {e}"));
                    break 'run;
                }
            };
            if kind == METransformNeedInput.0 as u32 {
                need_input += 1;
            } else if kind == METransformHaveOutput.0 as u32 {
                match read_output(&encoder.transform) {
                    Ok(Some((data, key))) => {
                        budget.spent(data.len());
                        let latency_ms = inflight
                            .pop_front()
                            .map_or(0.0, |t| t.elapsed().as_secs_f64() * 1000.0);
                        on_frame(Frame {
                            data,
                            key,
                            latency_ms,
                        });
                    }
                    Ok(None) => {}
                    Err(e) => {
                        result = Err(e);
                        break 'run;
                    }
                }
            }
        }

        let _ = (convert.get())(&pool, true);

        // Feed input: a fresh frame when capture produced one, else repeat the last on a timer.
        while need_input > 0 {
            let (slot, arrived) = match rx.try_recv() {
                Ok(queued) => {
                    passes = 0;
                    (queued.slot, queued.arrived)
                }
                Err(TryRecvError::Empty) => match last_slot {
                    Some(slot)
                        if last_input.elapsed()
                            >= if passes < REFINE_PASSES {
                                REFINE
                            } else {
                                KEEPALIVE
                            } =>
                    {
                        passes += 1;
                        (slot, Instant::now())
                    }
                    _ => break,
                },
                Err(TryRecvError::Disconnected) => break,
            };
            let after_pause = last_slot.is_none() || last_input.elapsed() >= PAUSE;
            let wanted = budget.bitrate(link, fps, after_pause);
            set_bitrate(&encoder, wanted, &mut applied_bitrate);
            if let Err(e) = submit(
                &encoder.transform,
                &nv12[slot].0,
                sample_time,
                frame_duration,
                dst_w,
                dst_h,
            ) {
                result = Err(e);
                break 'run;
            }
            sample_time += frame_duration;
            inflight.push_back(arrived);
            need_input -= 1;
            last_slot = Some(slot);
            last_input = Instant::now();
            progressed = true;
        }

        // The sharer's own preview: the picture the encoder was last given, so it never needs a
        // second capture of the window (and a minimized window just keeps its last frame).
        if !preview_failed
            && control.preview_wanted.load(Ordering::Relaxed)
            && last_preview.is_none_or(|at| at.elapsed() >= PREVIEW_EVERY)
        {
            if let Some(slot) = last_slot {
                last_preview = Some(Instant::now());
                if preview_texture.is_none() {
                    preview_texture = preview_staging(&gpu.device, dst_w, dst_h).ok();
                    preview_failed = preview_texture.is_none();
                }
                if let Some(staging) = &preview_texture {
                    match read_preview(&gpu, staging, &nv12[slot].0, dst_w, dst_h) {
                        Ok(image) => {
                            // JPEG encoding stays off the encoder loop.
                            let control = control.clone();
                            std::thread::spawn(move || {
                                let url = crate::capture::jpeg_data_url(&image, 72);
                                *control.preview.lock().unwrap() = Some(url);
                            });
                        }
                        Err(_) => preview_failed = true,
                    }
                }
            }
        }

        if !progressed {
            std::thread::sleep(Duration::from_micros(400));
        }
    }

    // --- shutdown -------------------------------------------------------------------------------
    let _ = pool.RemoveFrameArrived(frame_token);
    let _ = item.RemoveClosed(closed_token);
    let _ = session.Close();
    let _ = pool.Close();
    let _ = unsafe {
        encoder
            .transform
            .ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0)
    };
    let _ = unsafe {
        encoder
            .transform
            .ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0)
    };
    result?;
    Ok(if closed.load(Ordering::Relaxed) {
        End::SourceClosed
    } else {
        End::Stopped
    })
}

fn submit(
    transform: &IMFTransform,
    texture: &ID3D11Texture2D,
    time: i64,
    duration: i64,
    width: u32,
    height: u32,
) -> Result<(), String> {
    unsafe {
        let sample = ctx(MFCreateSample(), "amostra")?;
        let buffer = ctx(
            MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, texture, 0, false),
            "buffer de vídeo",
        )?;
        let _ = buffer.SetCurrentLength(width * height * 3 / 2);
        ctx(sample.AddBuffer(&buffer), "amostra")?;
        ctx(sample.SetSampleTime(time), "amostra")?;
        ctx(sample.SetSampleDuration(duration), "amostra")?;
        ctx(
            transform.ProcessInput(0, &sample, 0),
            "enviando quadro ao codificador",
        )
    }
}

/// Reads one encoded access unit; `None` when the encoder had nothing to hand over.
fn read_output(transform: &IMFTransform) -> Result<Option<(Vec<u8>, bool)>, String> {
    unsafe {
        let mut out = [MFT_OUTPUT_DATA_BUFFER::default()];
        let mut status = 0u32;
        ctx(
            transform.ProcessOutput(0, &mut out, &mut status),
            "lendo o quadro codificado",
        )?;
        let sample = std::mem::ManuallyDrop::take(&mut out[0].pSample);
        let _ = std::mem::ManuallyDrop::take(&mut out[0].pEvents);
        let Some(sample) = sample else {
            return Ok(None);
        };
        let buffer = ctx(sample.ConvertToContiguousBuffer(), "quadro codificado")?;
        let (mut data_ptr, mut len) = (std::ptr::null_mut(), 0u32);
        ctx(
            buffer.Lock(&mut data_ptr, None, Some(&mut len)),
            "quadro codificado",
        )?;
        let data = std::slice::from_raw_parts(data_ptr, len as usize).to_vec();
        let _ = buffer.Unlock();
        let key = sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) == 1;
        Ok(Some((data, key)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: u32 = 1920;
    const H: u32 = 1080;

    /// A page of made-up text: glyph-like cells, a different page for each seed.
    fn page(gpu: &Gpu, seed: u32) -> ID3D11Texture2D {
        let (w, h) = (W as usize, H as usize);
        let mut luma = vec![30u8; w * h * 3 / 2];
        luma[w * h..].fill(128);
        let mut random = seed.wrapping_mul(2_654_435_761) | 1;
        let mut next = || {
            random ^= random << 13;
            random ^= random >> 17;
            random ^= random << 5;
            random
        };
        for row in 0..h / 20 {
            for column in 0..w / 8 {
                let glyph = next();
                if glyph % 6 == 0 {
                    continue;
                }
                for bit in 0..30 {
                    if glyph >> bit & 1 == 1 {
                        let (x, y) = (column * 8 + bit % 5, row * 20 + 3 + bit / 5 * 2);
                        luma[y * w + x] = 210;
                        luma[(y + 1) * w + x] = 210;
                    }
                }
            }
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: W,
            Height: H,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let data = D3D11_SUBRESOURCE_DATA {
            pSysMem: luma.as_ptr().cast(),
            SysMemPitch: W,
            SysMemSlicePitch: 0,
        };
        let mut texture = None;
        unsafe {
            gpu.device
                .CreateTexture2D(&desc, Some(&data), Some(&mut texture))
        }
        .expect("page");
        texture.expect("page")
    }

    fn encode(encoder: &Encoder, texture: &ID3D11Texture2D, time: i64) -> usize {
        let mut submitted = false;
        loop {
            let event = unsafe { encoder.events.GetEvent(MF_EVENT_FLAG_NONE) }.expect("event");
            let kind = unsafe { event.GetType() }.expect("event type");
            if kind == METransformNeedInput.0 as u32 && !submitted {
                submit(&encoder.transform, texture, time, 166_666, W, H).expect("submit");
                submitted = true;
            } else if kind == METransformHaveOutput.0 as u32 {
                return read_output(&encoder.transform)
                    .expect("output")
                    .map_or(0, |(data, _)| data.len());
            }
        }
    }

    #[test]
    #[ignore = "needs a hardware encoder"]
    fn a_page_change_stays_within_what_it_was_given() {
        let _mf = MfGuard::new().expect("media foundation");
        let gpu = open_gpu().expect("gpu");
        // The last one is a share opened at its ceiling whose link turned out to be slow.
        for (opened, link) in [
            (2_000_000u32, 2_000_000u32),
            (5_000_000, 5_000_000),
            (10_000_000, 2_000_000),
        ] {
            let encoder = open_encoder(&gpu, W, H, 60, opened).expect("encoder");
            let mut applied = opened;
            let mut budget = Budget::new(link);
            let mut time = 0;
            for turn in 1..=3u32 {
                let texture = page(&gpu, turn);
                let mut sizes = Vec::new();
                for _ in 0..8 {
                    budget.elapsed(link, 0.1);
                    let wanted = budget.bitrate(link, 60, true);
                    set_bitrate(&encoder, wanted, &mut applied);
                    let bytes = encode(&encoder, &texture, time);
                    time += 166_666;
                    budget.spent(bytes);
                    sizes.push(bytes);
                }
                println!("opened {opened} link {link} page {turn}: {sizes:?}");
                let seconds = |bytes: usize| bytes as f64 * 8.0 / f64::from(link);
                // The first page is a keyframe. This text is far denser than a real page.
                let most = if turn == 1 { 0.6 } else { 0.35 };
                assert!(seconds(sizes[0]) < most, "{sizes:?}");
                assert!(seconds(sizes.iter().sum()) < 1.0, "{sizes:?}");
            }
        }
    }
}
