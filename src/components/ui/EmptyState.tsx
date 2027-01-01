import type { ReactNode } from "react";
import { Mascot, type MascotMood } from "../Mascot";

interface EmptyStateProps {
  title: string;
  hint?: string;
  /** O humor da mascote acima do título. */
  mood?: MascotMood;
  /** Ações do estado vazio, em geral uma primária. */
  actions?: ReactNode;
}

export function EmptyState({ title, hint, mood = "normal", actions }: EmptyStateProps) {
  return (
    <div className="ui-empty-state">
      <Mascot mood={mood} className="ui-empty-state-mascot" />
      <strong>{title}</strong>
      {hint && <p>{hint}</p>}
      {actions && <div className="ui-empty-state-actions">{actions}</div>}
    </div>
  );
}
