// filepath: c:\Live-Projects\Torri-AI\chatbotAI\src\app\(secure)\chatbot\_components\VoicebotTableLayout.tsx
import "./voicebottable.scss";
import React from 'react';

/// gradient avatar backgrounds, cycled by index - purely decorative, not data
const AVATAR_GRADIENTS = [
  "linear-gradient(135deg, #5C8DFF, #2E58EA)",
  "linear-gradient(135deg, #FFB454, #FF8A3D)",
  "linear-gradient(135deg, #34D399, #159672)",
  "linear-gradient(135deg, #9AA3C9, #5A6189)",
];

/// derive up to two initials from the real assistant name
function getInitials(name: string) {
  if (!name) return "?";
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

const VoicebotAvatar = ({ name, index }: { name: string; index: number }) => (
  <div
    style={{
      width: 36,
      height: 36,
      borderRadius: 10,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      fontWeight: 800,
      color: "#fff",
      fontSize: 13,
      flexShrink: 0,
      background: AVATAR_GRADIENTS[index % AVATAR_GRADIENTS.length],
    }}
  >
    {getInitials(name)}
  </div>
);

const VoicebotTableLayout = ({ voiceAssistantList, selectedAssistantHandler, getDate }: any) => {
  return (
    <div className="voicebot-table-container">
      <table className="voicebot-table">
        <thead>
          <tr>
            <th>Voicebot Name</th>
            <th>Number of Calls</th>
            <th>Last Used</th>
            <th>Last Trained</th>
          </tr>
        </thead>
        <tbody>
          {voiceAssistantList.map((assistant: any, index: number) => (
            <tr key={index} onClick={() => selectedAssistantHandler(assistant)}>
              <td>
                <div className="assistant-info">
                  <VoicebotAvatar name={assistant.assistantName} index={index} />
                  <span>{assistant.assistantName}</span>
                </div>
              </td>
              <td>{assistant?.metadata?.totalCallLogs || 0}</td>
              <td>{getDate(assistant?.metadata?.lastUsed) || "N.A"}</td>
              <td>{getDate(assistant?.metadata?.lastTrained) || "N.A"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

export default VoicebotTableLayout;