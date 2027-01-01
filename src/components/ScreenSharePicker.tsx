import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ShareQuality } from "../hooks/useTelinhaRoom";
import { isTauriRuntime } from "../lib/runtime";
import { ShareCancelledError } from "../media/displayShare";
import {
  WINDOWS_PICKER_ID,
  getNativeCapability,
  nativeShareFlag,
  setNativeShareFlag,
  type NativeCapability,
  type NativeSource,
} from "../media/nativeShare";
import {
  CONTENT_HINTS,
  CONTENT_KEY,
  FPS_HINTS,
  QUALITY_KEY,
  SHARE_CONTENTS,
  SHARE_FPS,
  SHARE_HEIGHTS,
  SHARE_PRESETS,
  parseShareChoice,
  parseShareContent,
  presetFor,
  serializeShareChoice,
  shareQualityFrom,
  shareSummary,
  type ShareFps,
  type ShareHeight,
} from "../media/shareQuality";
import { NativeSourcePicker, describeSource } from "./NativeSourcePicker";
import {
  type DiscordStatusMode,
  useDiscordStatusMode,
  writeDiscordStatusMode,
} from "../lib/discordPresence";
import { Button, Dialog, SegmentedControl, Switch } from "./ui";

const AUDIO_KEY = "telinha-share-audio";

const DISCORD_STATUS_OPTIONS: { value: DiscordStatusMode; label: string }[] = [
  { value: "link", label: "Com link" },
  { value: "plain", label: "Sem link" },
  { value: "off", label: "Desligado" },
];

const DISCORD_STATUS_HINTS: Record<DiscordStatusMode, string> = {
  link: "Seu perfil mostra \"Ao vivo no Telinha\" com um botão para assistir. Quem vê seu perfil pode entrar.",
  plain: "Seu perfil mostra \"Ao vivo no Telinha\", sem o link da sala.",
  off: "Nada aparece no seu perfil do Discord.",
};

interface ScreenSharePickerProps {
  onCancel: () => void;
  onShare: (sourceId: string, quality: ShareQuality) => Promise<void>;
}

interface GpuEncodeInfo {
  available: boolean;
  vendor: string;
  name: string;
}

export function ScreenSharePicker({ onCancel, onShare }: ScreenSharePickerProps) {
  const nativeRuntime = isTauriRuntime();
  const [choice, setChoice] = useState(() => parseShareChoice(localStorage.getItem(QUALITY_KEY)));
  const [content, setContent] = useState(() => parseShareContent(localStorage.getItem(CONTENT_KEY)));
  const [includeAudio, setIncludeAudio] = useState(
    () => localStorage.getItem(AUDIO_KEY) !== "0",
  );
  const discordStatus = useDiscordStatusMode();
  const [sharing, setSharing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // H.264 é automático: entra quando há encoder por GPU, sem toggle na interface.
  const [gpuInfo, setGpuInfo] = useState<GpuEncodeInfo | null>(null);
  // Experimental: seletor próprio com miniaturas, só quando o interruptor está ligado.
  const [nativeFlag, setNativeFlag] = useState(() => nativeShareFlag());
  const [capability, setCapability] = useState<NativeCapability | null>(null);
  // Com o seletor próprio são duas etapas: primeiro a fonte, depois a qualidade.
  const [source, setSource] = useState<NativeSource | null>(null);
  const nativeReady = nativeFlag && capability?.available === true;

  useEffect(() => {
    if (!nativeFlag) return;
    let cancelled = false;
    getNativeCapability()
      .then((found) => {
        if (!cancelled) setCapability(found);
      })
      .catch(() => {
        if (!cancelled) {
          setCapability({ available: false, vendor: "none", encoder: "", reason: "falha ao consultar" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [nativeFlag]);

  useEffect(() => {
    if (!nativeRuntime) {
      setGpuInfo({ available: false, vendor: "browser", name: "" });
      return;
    }
    void invoke<GpuEncodeInfo>("gpu_encode_info")
      .then(setGpuInfo)
      .catch(() => setGpuInfo({ available: false, vendor: "none", name: "" }));
  }, [nativeRuntime]);

  function choose(next: { height?: ShareHeight; fps?: ShareFps }) {
    const updated = { height: next.height ?? choice.height, fps: next.fps ?? choice.fps };
    setChoice(updated);
    localStorage.setItem(QUALITY_KEY, serializeShareChoice(updated));
  }

  async function share() {
    setSharing(true);
    setError(null);
    try {
      await onShare(
        nativeReady && source ? source.id : WINDOWS_PICKER_ID,
        shareQualityFrom(choice, {
          includeAudio,
          preferH264: Boolean(gpuInfo?.available),
          content,
        }),
      );
    } catch (cause) {
      // Cancelar a escolha de tela só devolve a pessoa ao diálogo, sem mensagem de erro.
      if (!(cause instanceof ShareCancelledError)) {
        setError(cause instanceof Error ? cause.message : "Não foi possível compartilhar");
      }
      setSharing(false);
    }
  }

  function toggleNativePicker(next: boolean) {
    setNativeShareFlag(next);
    setNativeFlag(next);
    setCapability(null);
    setSource(null);
    setError(null);
  }

  const preset = presetFor(choice);
  const choosingSource = nativeReady && !source;

  return (
    <Dialog
      title="Compartilhar tela"
      summary={shareSummary(choice)}
      onClose={onCancel}
      wide={choosingSource}
      footer={
        <>
          <Button variant="ghost" disabled={sharing} onClick={onCancel}>
            Cancelar
          </Button>
          {nativeReady && source && (
            <Button variant="outline" disabled={sharing} onClick={() => setSource(null)}>
              Voltar
            </Button>
          )}
          {!choosingSource && (
            <Button variant="primary" size="lg" disabled={sharing} onClick={() => void share()}>
              {sharing ? "Abrindo..." : nativeReady ? "Compartilhar" : "Escolher janela"}
            </Button>
          )}
        </>
      }
    >
      {choosingSource && <NativeSourcePicker value={null} onPick={setSource} />}

      {nativeReady && source && (
        <section className="share-chosen" aria-label="Fonte escolhida">
          <strong>{source.name}</strong>
          <span>{describeSource(source)}</span>
          {source.minimized && (
            <span>
              Está minimizada: a live só mostra imagem enquanto a janela estiver aberta.
            </span>
          )}
        </section>
      )}

      {!choosingSource && (
        <>
          {/* O envio nativo ainda não distingue: não oferecer o que ele não cumpre. */}
          {!nativeReady && (
            <section className="share-field">
              <header>
                <strong>O que você vai mostrar</strong>
              </header>
              <SegmentedControl
                label="O que você vai mostrar"
                value={content}
                onChange={(next) => {
                  setContent(next);
                  localStorage.setItem(CONTENT_KEY, next);
                }}
                options={SHARE_CONTENTS}
              />
              <p className="share-hint">{CONTENT_HINTS[content]}</p>
            </section>
          )}

          <section className="share-field">
            <header>
              <strong>Atalhos rápidos</strong>
              {/* "Personalizado" aparece sozinho quando a combinação não bate com um atalho. */}
              <span data-testid="share-preset-state">{preset ? preset.label : "Personalizado"}</span>
            </header>
            <div className="share-presets">
              {SHARE_PRESETS.map((item) => (
                <Button
                  key={item.id}
                  variant={preset?.id === item.id ? "primary" : "outline"}
                  onClick={() => choose({ height: item.height, fps: item.fps })}
                >
                  {item.label}
                </Button>
              ))}
            </div>
          </section>

          <section className="share-field">
            <header>
              <strong>Resolução</strong>
            </header>
            <SegmentedControl
              label="Resolução"
              value={choice.height}
              onChange={(height) => choose({ height })}
              options={SHARE_HEIGHTS.map((item) => ({ value: item.value, label: item.label }))}
            />
          </section>

          <section className="share-field">
            <header>
              <strong>Taxa de quadros</strong>
            </header>
            <SegmentedControl
              label="Taxa de quadros"
              value={choice.fps}
              onChange={(fps) => choose({ fps })}
              options={SHARE_FPS.map((item) => ({ value: item.value, label: item.label }))}
            />
            <p className="share-hint">{FPS_HINTS[choice.fps]}</p>
          </section>

          <Switch
            label="Incluir som do computador"
            hint={
              nativeReady
                ? "Tela: tudo menos o Discord. Janela: só o som desse aplicativo."
                : nativeRuntime
                  ? "O Discord fica de fora quando está aberto."
                  : "Inclui áudio quando a fonte escolhida permitir."
            }
            checked={includeAudio}
            onChange={(next) => {
              setIncludeAudio(next);
              localStorage.setItem(AUDIO_KEY, next ? "1" : "0");
            }}
          />

          {nativeRuntime && (
            <section className="share-field">
              <header>
                <strong>Status do Discord</strong>
              </header>
              <SegmentedControl
                label="Status do Discord"
                value={discordStatus}
                onChange={writeDiscordStatusMode}
                options={DISCORD_STATUS_OPTIONS}
              />
              <p className="share-hint">{DISCORD_STATUS_HINTS[discordStatus]}</p>
            </section>
          )}
        </>
      )}

      {nativeRuntime && !(nativeReady && source) && (
        <Switch
          label="Seletor de telas próprio (experimental)"
          hint="Escolha telas e janelas aqui dentro, com miniaturas e envio direto pelo app."
          checked={nativeFlag}
          onChange={toggleNativePicker}
        />
      )}

      {!nativeReady && (
        <p className="share-note">
          {nativeRuntime
            ? "O Windows mostra aplicativos e monitores no próximo passo."
            : "O navegador mostra abas, janelas e monitores no próximo passo."}
        </p>
      )}
      {nativeFlag && capability && !capability.available && (
        <p className="share-note">
          Compartilhamento nativo indisponível ({capability.reason ?? "sem codificador por GPU"});
          usando o seletor do Windows.
        </p>
      )}

      {error && (
        <p className="share-error" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
