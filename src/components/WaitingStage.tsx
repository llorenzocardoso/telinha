import type { ReactNode } from "react";
import { Mascot, type MascotMood } from "./Mascot";

interface WaitingStageProps {
  title: string;
  hint: string;
  mood?: MascotMood;
  /** As barras de ação (`WaitingBar`); a mascote fica em pé na primeira. */
  children: ReactNode;
}

/** O palco sem nenhuma tela: o que fazer agora, com a mascote em pé na barra de ação. */
export function WaitingStage({ title, hint, mood, children }: WaitingStageProps) {
  return (
    <section className="waiting">
      <div className="waiting-inner">
        <div className="waiting-head">
          <div className="waiting-text">
            <h2>{title}</h2>
            <p>{hint}</p>
          </div>
          <Mascot mood={mood} className="waiting-mascot" />
        </div>
        <div className="waiting-bars">{children}</div>
      </div>
    </section>
  );
}

export function WaitingBar({ children, action }: { children: ReactNode; action: ReactNode }) {
  return (
    <div className="waiting-bar">
      <span className="waiting-bar-content">{children}</span>
      {action}
    </div>
  );
}
