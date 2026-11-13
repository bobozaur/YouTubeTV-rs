import { ipcRenderer } from 'electron';
import { parsePageEvent, type PageCommand } from './protocol';

if (location.origin === 'https://www.youtube.com' && location.pathname.startsWith('/tv')) {
  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin || event.data?.channel !== 'youtube-tv:page') return;
    const value = parsePageEvent(event.data.event);
    if (value) ipcRenderer.send('page-event', value);
  });
  ipcRenderer.on('page-command', (_event, command: PageCommand) => {
    window.postMessage({ channel: 'youtube-tv:host', command }, location.origin);
  });
}
