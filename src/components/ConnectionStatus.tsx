import { TriangleAlert } from "lucide-react";
import { Button } from "./ui";

interface ErrorNoticeProps {
  error: string;
  /** O app já está tentando sozinho: só um aviso curto, sem nada para a pessoa fazer. */
  recovering?: boolean;
  copied: boolean;
  onCopy: () => void;
  onRetry?: () => void;
  overlay?: boolean;
}

/** A primeira frase diz o que houve e vira o título; o resto explica. */
function splitMessage(error: string): [title: string, hint: string] {
  const end = error.indexOf(". ");
  return end < 0 ? [error.replace(/\.$/, ""), ""] : [error.slice(0, end), error.slice(end + 2)];
}

export function ErrorNotice({ error, recovering, copied, onCopy, onRetry, overlay }: ErrorNoticeProps) {
  const place = overlay ? "is-overlay" : "";

  if (recovering) {
    return (
      <div className={`room-recovering ${place}`} role="status">
        <span className="room-recovering-spinner" aria-hidden="true" />
        <span>{error}</span>
      </div>
    );
  }

  const [title, hint] = splitMessage(error);
  return (
    <div className={`room-error ${place}`} role="alert">
      <span className="room-error-icon" aria-hidden="true">
        <TriangleAlert strokeWidth={2.2} />
      </span>
      <div className="room-error-text">
        <strong>{title}</strong>
        {hint && <p>{hint}</p>}
      </div>
      <div className="room-error-actions">
        {onRetry && (
          <Button size="sm" variant="primary" onClick={onRetry}>
            Tentar novamente
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onCopy}>
          {copied ? "Diagnóstico copiado" : "Copiar diagnóstico"}
        </Button>
      </div>
    </div>
  );
}
