import React, { useEffect, useRef, useState } from "react";
import { Switch } from "antd";
import { VOICES, voicePreviewUrl } from "@/voice/voices";
import { voiceModeSetting, type VoiceModeSetting } from "@/voice/settings";

/**
 * The owner's voice-mode controls (#115): whether the website widget offers
 * voice mode, and the voice it speaks in, with a short preview of each voice.
 * Controlled: it shows the raw `voiceMode` block from the bot settings (a bot
 * without one reads as off with the default voice) and reports every change
 * as a full block, which the Chat interface's Save button stores.
 */
export default function VoiceModeSettings({
  value,
  onChange,
}: {
  value: unknown;
  onChange: (next: VoiceModeSetting) => void;
}) {
  const setting = voiceModeSetting(value);
  const [playing, setPlaying] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);

  const stopPreview = () => {
    audio.current?.pause();
    audio.current = null;
    setPlaying(null);
  };

  /// one preview at a time; pressing the playing one again stops it
  const togglePreview = (id: string) => {
    const wasPlaying = playing === id;
    stopPreview();
    if (wasPlaying) return;
    const clip = new Audio(voicePreviewUrl(id));
    audio.current = clip;
    clip.onended = () => {
      if (audio.current === clip) stopPreview();
    };
    setPlaying(id);
    clip.play().catch(() => {
      if (audio.current === clip) stopPreview();
    });
  };

  useEffect(() => () => audio.current?.pause(), []);

  return (
    <section className="st-card st-ci-sec st-voice-sec">
      <h2 className="st-h">Voice</h2>
      <p className="st-sub">Let visitors talk to your assistant out loud and hear it answer.</p>

      <div className="st-toggle-row st-toggle-row--first">
        <div>
          <div className="st-toggle-row__title">Voice mode on website widget</div>
          <div className="st-help">
            Adds a voice button to the chat on your website. You can always try voice mode in this dashboard&apos;s preview.
          </div>
        </div>
        <Switch
          checked={setting.enabled}
          onChange={(enabled) => onChange({ ...setting, enabled })}
          aria-label="Voice mode on website widget"
        />
      </div>

      <div>
        <div className="st-toggle-row__title" id="st-voice-label">
          Voice
        </div>
        <div className="st-voices" role="radiogroup" aria-labelledby="st-voice-label">
          {VOICES.map((v) => {
            const on = setting.voice === v.id;
            const isPlaying = playing === v.id;
            return (
              <div key={v.id} className={`st-voice${on ? " is-on" : ""}`}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={on}
                  className="st-voice__pick"
                  onClick={() => onChange({ ...setting, voice: v.id })}
                >
                  <span className="st-radio" aria-hidden="true" />
                  <span className="st-voice__text">
                    <span className="st-voice__name">{v.name}</span>
                    <span className="st-voice__kind">{v.gender === "female" ? "Female" : "Male"}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className={`st-voice__play${isPlaying ? " is-playing" : ""}`}
                  aria-label={isPlaying ? `Stop ${v.name} preview` : `Play ${v.name} preview`}
                  title={isPlaying ? "Stop" : "Preview"}
                  onClick={() => togglePreview(v.id)}
                >
                  {isPlaying ? (
                    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
                      <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" />
                    </svg>
                  ) : (
                    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M8 5.5v13a1 1 0 0 0 1.5.9l10.4-6.5a1 1 0 0 0 0-1.8L9.5 4.6A1 1 0 0 0 8 5.5z" fill="currentColor" />
                    </svg>
                  )}
                </button>
              </div>
            );
          })}
        </div>
        <p className="st-help">Applies to new voice conversations, here and on your website, once you save.</p>
      </div>
    </section>
  );
}
