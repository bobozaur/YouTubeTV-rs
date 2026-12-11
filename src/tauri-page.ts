import { parsePageEvent, type PageCommand, type PageEvent } from './protocol';

interface ReceiverWorld extends Window {
  webkit: { messageHandlers: { youtubeTV: { postMessage(message: string): void } } };
  receiverDocument?: number;
  activateReceiver(document: number): void;
  sendReceiverCommand(document: number, command: PageCommand): void;
}

// WebKit activates each committed document in this isolated world. Queued
// messages from a superseded document carry its old generation.
const receiver = window as unknown as ReceiverWorld;
const origin = 'https://www.youtube.com';
let documentId: number | undefined;
const queued: PageEvent[] = [];
function post(event: PageEvent) {
  receiver.webkit.messageHandlers.youtubeTV.postMessage(JSON.stringify({ document: documentId, event }));
}
receiver.activateReceiver = id => {
  documentId = id;
  for (const event of queued.splice(0)) post(event);
};
if (receiver.receiverDocument !== undefined) receiver.activateReceiver(receiver.receiverDocument);
receiver.sendReceiverCommand = (id, command) => {
  if (documentId === id && location.origin === origin)
    window.postMessage({ channel: 'youtube-tv:host', command }, origin);
};

window.addEventListener('message', event => {
  if (event.source !== window || event.origin !== origin || event.origin !== location.origin
      || !(location.pathname === '/tv' || location.pathname.startsWith('/tv/'))
      || event.data?.channel !== 'youtube-tv:page') return;
  const observation = parsePageEvent(event.data.event);
  if (!observation) return;
  if (documentId !== undefined) post(observation);
  else if (queued.length < 32) queued.push(observation);
});
