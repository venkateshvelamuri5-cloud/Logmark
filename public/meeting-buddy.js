
// Fallback toast if not defined by the host HTML page
if (typeof window.toast !== 'function') {
  window.toast = function(msg, type='ok') {
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.style.position = 'fixed';
      el.style.bottom = '20px';
      el.style.right = '20px';
      el.style.padding = '10px 18px';
      el.style.borderRadius = '8px';
      el.style.fontSize = '12px';
      el.style.fontWeight = '700';
      el.style.zIndex = '9999';
      document.body.appendChild(el);
    }
    el.style.background = type === 'err' ? 'rgba(255,78,106,0.9)' : 'rgba(0,229,160,0.9)';
    el.style.color = type === 'err' ? '#fff' : '#000';
    el.textContent = msg;
    el.style.display = 'block';
    setTimeout(() => { el.style.display = 'none'; }, 3000);
  };
}


let meetingTranscript = '';
let isMeetingActive = false;
let mediaRecorder;
let audioChunks = [];
let transcriber = null;
let isModelLoading = false;

// Import transformers.js dynamically
async function loadWhisper() {
  if (transcriber) return transcriber;
  if (isModelLoading) return null;
  
  isModelLoading = true;
  toast('Downloading offline audio model (Whisper-Base (High Quality)). This may take a minute...', 'ok');
  
  try {
    const { pipeline, env } = await import('https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2');
    env.allowLocalModels = false;
    transcriber = await pipeline('automatic-speech-recognition', 'Xenova/whisper-base.en');
    toast('Audio model loaded! Ready for offline transcription.', 'ok');
  } catch (e) {
    console.error(e);
    toast('Failed to load audio model: ' + e.message, 'err');
  }
  isModelLoading = false;
  return transcriber;
}

// Convert Blob to Float32Array at 16kHz for Whisper
async function processAudioBlob(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
  const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
  return audioBuffer.getChannelData(0); // Float32Array of the audio
}

async function toggleMeetingBuddy() {
  const btn = document.getElementById('toggleMeetingBtn');

  if (isMeetingActive) {
    // Stop meeting
    isMeetingActive = false;
    btn.innerHTML = '⚙ Processing Audio...';
    btn.style.background = 'var(--bg)';
    btn.style.color = 'var(--text3)';
    btn.style.borderColor = 'var(--border)';
    btn.disabled = true;
    
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      mediaRecorder.stop();
    }
    return;
  }

  // Start meeting
  const model = await loadWhisper();
  if (!model) {
    if (isModelLoading) toast('Please wait for the model to finish downloading.', 'err');
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    mediaRecorder = new MediaRecorder(stream);

    // Audio volume indicator
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const analyser = audioCtx.createAnalyser();
    const source = audioCtx.createMediaStreamSource(stream);
    source.connect(analyser);
    analyser.fftSize = 256;
    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    
    function drawVolume() {
      if (!isMeetingActive) return;
      analyser.getByteFrequencyData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
      let avg = sum / dataArray.length;
      let bars = [' ', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
      let barIdx = Math.min(7, Math.floor((avg / 100) * 8));
      btn.innerHTML = '🔴 Listening ' + bars[barIdx] + ' (Click to Stop)';
      requestAnimationFrame(drawVolume);
    }
    drawVolume();

    audioChunks = [];

    mediaRecorder.ondataavailable = (event) => {
      if (event.data.size > 0) audioChunks.push(event.data);
    };

    mediaRecorder.onstop = async () => {
      const audioBlob = new Blob(audioChunks, { type: 'audio/webm' });
      toast('Transcribing meeting offline...', 'ok');
      
      try {
        const audioData = await processAudioBlob(audioBlob);
        const output = await transcriber(audioData);
        
        
        meetingTranscript = output.text;
        
        // Generate a text file with the transcript
        const dateStr = new Date().toISOString().slice(0, 10);
        const fileName = `Meeting_Transcript_${dateStr}.txt`;
        const transcriptFile = new File([meetingTranscript], fileName, { type: 'text/plain' });
        
        // Attach the file to the chat UI
        if (window.attachFiles) {
          window.attachFiles([transcriptFile]);
        }
        
        // Prompt the model to summarize and diarize based on context
        const chatInput = document.getElementById('chatInput');
        chatInput.value = "Please review the attached meeting transcript. \n\n1. Analyze the context to infer who is speaking (e.g., Interviewer vs Candidate, or Manager vs Employee). \n2. Provide a clear summary with the names/roles of the people who spoke, and what each person said. \n3. List any Action Items.";
        chatInput.value += "\n\n--- TRANSCRIPT PREVIEW ---\n" + meetingTranscript;
        chatInput.style.height = 'auto';
        chatInput.style.height = Math.min(chatInput.scrollHeight, 200) + 'px';
        
        toast('Meeting transcript saved as an attachment!', 'ok');

      } catch (err) {
        console.error(err);
        toast('Error transcribing audio.', 'err');
      } finally {
        // Reset UI
        btn.innerHTML = '🎤 Meeting Mode';
        btn.disabled = false;
        stream.getTracks().forEach(track => track.stop());
      }
    };

    meetingTranscript = '';
    isMeetingActive = true;
    btn.innerHTML = '🔴 Listening... (Click to Stop)';
    btn.style.background = 'rgba(255, 78, 106, 0.1)';
    btn.style.color = 'var(--danger)';
    btn.style.borderColor = 'rgba(255, 78, 106, 0.3)';
    
    document.getElementById('chatInput').value = "[RECORDING MEETING...]\nSpeak now. The transcript will be generated offline when you click Stop.";

    mediaRecorder.start();
    toast('Meeting Buddy Started! Recording...', 'ok');
  } catch (err) {
    console.error(err);
    toast('Microphone access denied.', 'err');
  }
}

window.toggleMeetingBuddy = toggleMeetingBuddy;
