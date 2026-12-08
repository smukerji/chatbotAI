/// Horizontal "more" icon for the chatbot card/row action menus.
/// Drawn with currentColor so it follows the button's text colour on the dark theme.
export default function MoreDotsIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="19" cy="12" r="2" />
    </svg>
  );
}
