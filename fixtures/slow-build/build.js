'use strict';

// A build that hangs for 60 seconds: used to prove the kill switch stops
// the agent mid-run (the build process is killed, not allowed to finish).
console.log('slow build started — hanging for 60s');
setTimeout(() => {
  console.log('slow build finished (this line means the kill switch FAILED)');
}, 60000);
