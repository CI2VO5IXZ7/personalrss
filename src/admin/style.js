export const adminStyle = `
:root {
  color-scheme: dark;
  font-family: Inter, ui-sans-serif, sans-serif;
  background: #0F0F11;
  color: #F4F4F5;
}
* { box-sizing: border-box; }
body { margin: 0; background: #0F0F11; font-size: 14px; line-height: 1.6; }
.shell { max-width: 1100px; margin: 0 auto; padding: 24px 16px 48px; }
.hidden { display: none; }
.card {
  background: #1A1A1E;
  border: 1px solid rgba(255,255,255,0.08);
  border-radius: 16px;
  box-shadow: 0 8px 24px rgba(0,0,0,0.28);
  padding: 16px;
  margin-bottom: 16px;
}
h1, h2 { margin: 0 0 8px; font-weight: 700; }
.muted { color: #A1A1AA; margin: 0; }
.error { color: #FCA5A5; min-height: 1.2em; }
.topbar, .toolbar, .row-actions, .form-grid { display: flex; gap: 8px; flex-wrap: wrap; align-items: end; }
#dynamicFields { display: contents; }
.topbar { justify-content: space-between; align-items: center; margin-bottom: 16px; }
.stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
.stats strong { display: block; font-size: 28px; }
label { display: block; font-size: 12px; color: #A1A1AA; }
input, select {
  background: #0F0F11;
  color: #F4F4F5;
  border: 1px solid rgba(255,255,255,0.12);
  border-radius: 12px;
  padding: 8px 12px;
  min-height: 40px;
}
.btn {
  background: #7C6CFF;
  color: white;
  border: 0;
  border-radius: 12px;
  padding: 8px 14px;
  min-height: 40px;
  font-weight: 700;
  cursor: pointer;
}
.btn:disabled { opacity: 0.6; cursor: progress; }
.btn-secondary { background: transparent; border: 1px solid rgba(255,255,255,0.16); }
.btn-danger { background: #7F1D1D; }
.list { display: grid; gap: 8px; }
.generator {
  border: 1px solid rgba(255,255,255,0.08);
  border-radius: 16px;
  padding: 12px;
}
.meta { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px 12px; margin: 8px 0; }
.meta span { color: #A1A1AA; }
.preview { white-space: pre-wrap; }
.toasts { position: fixed; right: 16px; bottom: 16px; display: grid; gap: 8px; }
.toast { background: #1A1A1E; border-radius: 12px; padding: 8px 12px; border: 1px solid rgba(255,255,255,0.08); }
@media (max-width: 720px) {
  .stats, .meta { grid-template-columns: 1fr; }
  .shell { padding: 16px 12px 32px; }
}
`;
