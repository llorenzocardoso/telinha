import { useEffect, useState } from "react";

/** Duração no ar, em m:ss ou h:mm:ss. */
export function formatAirTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

interface LiveBadgeProps {
  /** Quando a live entrou no ar; sem isso o selo só diz "Ao vivo". */
  since?: number;
}

export function LiveBadge({ since }: LiveBadgeProps) {
  return (
    <span className="ui-live-badge">
      <span className="ui-live-dot" aria-hidden="true" />
      Ao vivo
      {since !== undefined && (
        <>
          <span aria-hidden="true">·</span>
          <AirTime since={since} />
        </>
      )}
    </span>
  );
}

/** O relógio mora aqui para o segundo que passa redesenhar só estes números, não a sala toda. */
function AirTime({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <time className="ui-live-time">{formatAirTime(now - since)}</time>;
}
