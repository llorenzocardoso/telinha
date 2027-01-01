import { useEffect, useRef, useState } from "react";
import { createRoom, enterRoom, isValidRoomCode, type RoomSession } from "../lib/api";
import { roomCodeFromInput } from "../lib/roomCode";
import { isAndroidApp } from "../lib/androidBridge";
import { isTauriRuntime } from "../lib/runtime";
import { Mascot } from "../components/Mascot";
import { Button } from "../components/ui";

const NAME_KEY = "telinha-display-name";
const RELEASES_URL = "https://github.com/llorenzocardoso/telinha/releases/latest";
const MAX_NAME_LENGTH = 24;

export interface HomeInvite {
  code: string;
  name?: string;
}

interface HomeScreenProps {
  onJoin: (session: RoomSession) => void;
  error?: string | null;
  /** Convite aberto por link: preenche o código e destaca o botão de entrar. */
  invite?: HomeInvite | null;
  onDismissInvite?: () => void;
  joining?: boolean;
  beforeEnter?: () => Promise<void>;
}

export function HomeScreen({
  onJoin,
  error: incomingError,
  invite,
  onDismissInvite,
  joining,
  beforeEnter,
}: HomeScreenProps) {
  const [displayName, setDisplayName] = useState(() => localStorage.getItem(NAME_KEY) ?? "");
  const [code, setCode] = useState(invite?.code ?? "");
  const nameInput = useRef<HTMLInputElement>(null);
  const joinButton = useRef<HTMLButtonElement>(null);
  const [operation, setOperation] = useState<"create" | "join" | null>(null);
  const [error, setError] = useState<string | null>(incomingError ?? null);
  const nickname = displayName.trim();
  const busy = operation !== null || Boolean(joining);
  const codeReady = isValidRoomCode(code);

  useEffect(() => {
    if (incomingError) setError(incomingError);
  }, [incomingError]);

  // O convite vira o próprio formulário de entrar: vale o nome que estiver no campo.
  useEffect(() => {
    if (!invite) return;
    setCode(invite.code);
    const name =
      invite.name?.trim().slice(0, MAX_NAME_LENGTH) || nameInput.current?.value.trim() || "";
    setDisplayName(name);
    // Depois do render, quando o botão já está habilitado pelo nome.
    const focus = window.setTimeout(() => {
      (name ? joinButton.current : nameInput.current)?.focus();
    }, 0);
    return () => window.clearTimeout(focus);
  }, [invite]);

  function persistName() {
    localStorage.setItem(NAME_KEY, nickname);
    return nickname;
  }

  async function handleCreate() {
    if (!nickname) {
      setError("Digite seu nome para continuar.");
      return;
    }
    setOperation("create");
    setError(null);
    try {
      await beforeEnter?.();
      onJoin(await createRoom(persistName()));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível criar a sala.");
    } finally {
      setOperation(null);
    }
  }

  async function handleJoin(event: React.FormEvent) {
    event.preventDefault();
    if (!codeReady) {
      setError("Digite o código de 6 caracteres da sala.");
      return;
    }
    if (!nickname) {
      setError("Digite seu nome para continuar.");
      return;
    }
    setOperation("join");
    setError(null);
    try {
      await beforeEnter?.();
      onJoin(await enterRoom(code, persistName()));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível entrar na sala.");
    } finally {
      setOperation(null);
    }
  }

  const createButton = (
    <Button
      key="create"
      variant={invite ? "outline" : "primary"}
      size="lg"
      block
      disabled={busy || !nickname}
      onClick={() => void handleCreate()}
    >
      {operation === "create" ? "Abrindo sala..." : "Criar sala"}
    </Button>
  );

  const joinForm = (
    <form key="join" className="home-join" onSubmit={handleJoin}>
      <label className="home-field">
        <span>Código ou link do convite</span>
        <input
          type="text"
          placeholder="Cole aqui o convite que você recebeu"
          value={code}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          onChange={(event) => setCode(roomCodeFromInput(event.target.value))}
        />
      </label>
      <Button
        ref={joinButton}
        type="submit"
        variant={invite ? "primary" : "tonal"}
        size="lg"
        disabled={busy || !codeReady || !nickname}
      >
        {operation === "join" || joining ? "Entrando..." : "Entrar na sala"}
      </Button>
    </form>
  );

  return (
    <main className="screen home">
      <div className="home-shell">
        <header className="home-head">
          <div>
            <h1>telinha</h1>
            <p>Todo mundo na mesma tela.</p>
          </div>
          {/* A TV fica em pé na borda do campo do nome. */}
          <Mascot mood={error ? "error" : busy ? "wait" : "normal"} className="home-mascot" />
        </header>

        {/* Uma faixa única: o mesmo nome serve para criar e para entrar. */}
        <label className="home-field">
          <span>Seu nome</span>
          <input
            ref={nameInput}
            type="text"
            placeholder="Como você quer aparecer"
            value={displayName}
            maxLength={MAX_NAME_LENGTH}
            autoComplete="nickname"
            disabled={busy}
            onChange={(event) => setDisplayName(event.target.value)}
          />
        </label>

        {invite && (
          <div className="home-invite" role="status">
            <p>
              Você foi convidado para a sala <strong>{invite.code}</strong>. Confira seu nome e
              clique em <strong>Entrar na sala</strong>.
            </p>
            <button type="button" className="home-invite-dismiss" onClick={onDismissInvite}>
              Ignorar
            </button>
          </div>
        )}

        {/* Com convite, entrar vem primeiro e ganha o destaque. */}
        {invite ? [joinForm, createButton] : [createButton, joinForm]}

        {joining && (
          <p className="home-hint" aria-live="polite">
            Entrando na sala...
          </p>
        )}
        {error && (
          <p className="home-error" role="alert">
            {error}
          </p>
        )}

        {!error && <p className="home-note">Sem conta. A imagem vai direto entre vocês.</p>}
        {!isTauriRuntime() && !isAndroidApp() && (
          <p className="home-note">
            Usa Windows?{" "}
            <a href={RELEASES_URL} target="_blank" rel="noreferrer">
              Baixe o app
            </a>{" "}
            para escolher telas com miniaturas e capturar o áudio do sistema.
          </p>
        )}
      </div>
    </main>
  );
}
