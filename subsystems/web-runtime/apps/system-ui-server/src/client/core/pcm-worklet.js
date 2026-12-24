// The microphone's audio worklet (WebAudioClient). A file, not a blob: the pages' content policy runs
// only scripts of this origin.
function PCMProcessor() {
  AudioWorkletProcessor.call(this);
  this.buffer = [];
}
PCMProcessor.prototype = Object.create(AudioWorkletProcessor.prototype);
PCMProcessor.prototype.process = function(inputs, outputs, parameters) {
  const input = inputs[0];
  if (input && input.length > 0) {
    const channelData = input[0];
    this.port.postMessage(channelData);
  }
  return true;
};
registerProcessor('pcm-processor', PCMProcessor);
