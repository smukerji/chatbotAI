"use client";
import "./agentic.css";

/** Tappable reply chips. Reusable for whenever a real suggested-replies
 * source exists; no backend "suggestions" feature exists yet so callers
 * pass their own short list (e.g. a static yes/no pair after an approval
 * question) rather than this component inventing one. */
export default function QuickReplies({
  options,
  onPick,
}: {
  options: string[];
  onPick: (text: string) => void;
}) {
  if (!options || options.length === 0) return null;
  return (
    <div className="a-quick-replies">
      {options.map((opt) => (
        <span key={opt} className="a-quick-reply" onClick={() => onPick(opt)}>
          {opt}
        </span>
      ))}
    </div>
  );
}
