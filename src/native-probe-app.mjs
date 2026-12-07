import { App } from '@modelcontextprotocol/ext-apps';
const status = document.getElementById('probe-status');
const context = document.getElementById('probe-context');
const app = new App({ name: 'chat-clips-native-probe', version: '0.3.1' }, { availableDisplayModes: ['fullscreen', 'inline'] }, { autoResize: false });
app.ontoolresult = result => {
  context.textContent = result.structuredContent?.threadId || '宿主未提供会话 ID';
};
app.connect().then(() => { status.textContent = '原生面板已连接'; }).catch(() => { status.textContent = '面板已挂载，但宿主初始化失败'; });
