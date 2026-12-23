// 16px line icons drawn for Molat. Each is decorative: its control carries the name.
const icon = (body: string) =>
  `<svg class="molat-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  bold: icon('<path d="M4.5 2.75h4.25a2.6 2.6 0 0 1 0 5.2H4.5zM4.5 7.95h4.9a2.65 2.65 0 0 1 0 5.3H4.5z" stroke-width="1.75"/>'),
  italic: icon('<path d="M10.5 2.75H6.75M9.25 13.25H5.5M9.1 2.75 6.9 13.25"/>'),
  underline: icon('<path d="M4.75 2.75v4.5a3.25 3.25 0 0 0 6.5 0v-4.5M3.75 13.75h8.5"/>'),
  strike: icon('<path d="M2.75 8h10.5M10.9 4.6c-.45-1.1-1.55-1.85-2.9-1.85-1.75 0-3 .95-3 2.3 0 .55.2 1 .55 1.35M5 11.3c.45 1.2 1.6 1.95 3.1 1.95 1.85 0 3.15-.95 3.15-2.4 0-.35-.1-.7-.25-1"/>'),
  code: icon('<path d="M6 4.25 2.25 8 6 11.75M10 4.25 13.75 8 10 11.75"/>'),
  link: icon('<path d="M7 9a2.75 2.75 0 0 0 3.9 0l2-2A2.75 2.75 0 0 0 9 3.1l-.6.6M9 7a2.75 2.75 0 0 0-3.9 0l-2 2A2.75 2.75 0 0 0 7 12.9l.6-.6"/>'),
  bulletList: icon('<path d="M6.25 4h7M6.25 8h7M6.25 12h7"/><circle cx="3" cy="4" r=".6" fill="currentColor"/><circle cx="3" cy="8" r=".6" fill="currentColor"/><circle cx="3" cy="12" r=".6" fill="currentColor"/>'),
  orderedList: icon('<path d="M6.75 4h6.5M6.75 8h6.5M6.75 12h6.5M2.5 2.75h1v3M2.5 5.75h2M2.5 9.5c.2-.4.55-.6.95-.6.5 0 .85.3.85.75 0 .75-1.8 1.4-1.8 2.6h1.8"/>'),
  quote: icon('<path d="M3 3.25v9.5M6.25 4.5h7M6.25 8h7M6.25 11.5h4.5"/>'),
  taskList: icon('<rect x="2" y="2.75" width="3.25" height="3.25" rx=".75"/><path d="m2.5 11.6.8.8 1.6-1.9M7.25 4.4h6M7.25 11.6h6"/>'),
  undo: icon('<path d="M5.25 3.75 2.5 6.5l2.75 2.75M2.5 6.5h6.75a3.75 3.75 0 0 1 0 7.5H7.5"/>'),
  redo: icon('<path d="M10.75 3.75 13.5 6.5l-2.75 2.75M13.5 6.5H6.75a3.75 3.75 0 0 0 0 7.5H8.5"/>'),
  suggest: icon('<path d="M2.75 13.25 3.4 10.2l7-7a1.2 1.2 0 0 1 1.7 0l.7.7a1.2 1.2 0 0 1 0 1.7l-7 7zM9.5 4.1l2.4 2.4"/>'),
  table: icon('<rect x="2.25" y="3" width="11.5" height="10" rx="1.5"/><path d="M2.25 6.5h11.5M2.25 9.75h11.5M6.25 3v10M9.75 3v10"/>'),
  chevronDown: icon('<path d="m4.5 6.25 3.5 3.5 3.5-3.5"/>'),
  chevronUp: icon('<path d="m4.5 9.75 3.5-3.5 3.5 3.5"/>'),
  close: icon('<path d="m4 4 8 8M12 4l-8 8"/>'),
  matchCase: icon('<path d="M1.75 12 5 4l3.25 8M2.9 9.25h4.2M14.25 7v5M14.25 9.5a2.25 2.5 0 1 1-4.5 0 2.25 2.5 0 0 1 4.5 0z"/>'),
  replace: icon('<path d="M3 3.25h6M3 6.25h3.5M12.75 4.5v3a2 2 0 0 1-2 2H4M6 7.25 3.75 9.5 6 11.75M9 12.75h4"/>'),
  check: icon('<path d="m3.25 8.5 3 3 6.5-7"/>'),
  comment: icon('<path d="M2.75 3.75h10.5v7h-5l-3 2.5v-2.5h-2.5z"/>'),
  openLink: icon('<path d="M9.25 2.75h4v4M13.25 2.75 7.5 8.5M11.25 9.75v3.5h-8.5v-8.5h3.5"/>'),
  edit: icon('<path d="M9.75 3.75l2.5 2.5M2.75 13.25l.6-2.9 7.4-7.4a1.4 1.4 0 0 1 2 0l.3.3a1.4 1.4 0 0 1 0 2l-7.4 7.4z"/>'),
  removeLink: icon('<path d="M2.75 4.5h10.5M6.5 4.5V2.75h3V4.5M4.25 4.5l.6 8.75h6.3l.6-8.75"/>'),
  offline: icon('<path d="M2.5 8a5.5 5.5 0 0 1 11 0M5 10.25a3 3 0 0 1 6 0M8 13h.01M2.5 2.5l11 11"/>'),
  syncing: icon('<path d="M13 7a5 5 0 0 0-9-2.25L3 6M3 2.75V6h3.25M3 9a5 5 0 0 0 9 2.25L13 10M13 13.25V10h-3.25"/>'),
  error: icon('<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.5M8 11h.01"/>'),
} as const;
