import { parsePageEvent } from './protocol';

interface ReceiverWorld extends Window {
  webkit: { messageHandlers: { youtubeTV: { postMessage(message: string): void } } };
}

// WebKit installs this listener in a separate JavaScript world in the top frame.
// The page can post receiver observations but never obtains the native handler.
const receiver = window as unknown as ReceiverWorld;
window.addEventListener('message', event => {
  if (event.source !== window || event.origin !== 'https://www.youtube.com' || event.origin !== location.origin
      || !(location.pathname === '/tv' || location.pathname.startsWith('/tv/'))
      || event.data?.channel !== 'youtube-tv:page') return;
  const observation = parsePageEvent(event.data.event);
  if (observation) receiver.webkit.messageHandlers.youtubeTV.postMessage(JSON.stringify(observation));
});
