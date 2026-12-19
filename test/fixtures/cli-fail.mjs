console.log('starting failing trigger');
console.error('fixture failed on purpose');
process.exitCode = 7;
