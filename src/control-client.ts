import { CONTROL_ACTIONS, controlRequest, type ControlAction } from './control';

const action = process.argv[2];
if (!(CONTROL_ACTIONS as readonly string[]).includes(action)) {
  console.error(`Usage: youtube-tv-control ${CONTROL_ACTIONS.join('|')}`);
  process.exitCode = 2;
} else {
  void controlRequest(action as ControlAction).then(reply => {
    console.log(JSON.stringify(reply));
    process.exitCode = reply.ok ? 0 : 1;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
