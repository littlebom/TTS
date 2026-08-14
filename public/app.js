document.addEventListener('DOMContentLoaded', () => {
    const startBtn = document.getElementById('start-btn');
    const fullscreenBtn = document.getElementById('fullscreen-btn');
    const micSelect = document.getElementById('mic-select');
    const modeSelect = document.getElementById('mode-select');
    const statusText = document.getElementById('status-text');
    const statusDot = document.querySelector('.dot');
    const subtitleContainer = document.getElementById('subtitle-container');
    const sourceText = document.getElementById('source-text');
    const translatedText = document.getElementById('translated-text');

    let isListening = false;
    let audioContext;
    let processor;
    let mediaStream;
    let socket;

    // Simulate populating microphones
    async function getMicrophones() {
        try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            const audioInputs = devices.filter(device => device.kind === 'audioinput');
            
            if (audioInputs.length > 0) {
                micSelect.innerHTML = '';
                audioInputs.forEach(device => {
                    const option = document.createElement('option');
                    option.value = device.deviceId;
                    option.text = device.label || `Microphone ${micSelect.length + 1}`;
                    micSelect.appendChild(option);
                });
            }
        } catch (err) {
            console.warn('Could not enumerate devices:', err);
        }
    }

    navigator.mediaDevices.getUserMedia({ audio: true })
        .then(stream => {
            getMicrophones();
            stream.getTracks().forEach(track => track.stop());
        })
        .catch(err => {
            console.error('Microphone permission denied', err);
            statusText.textContent = 'Microphone permission denied';
        });

    function initSocket() {
        if (!socket) {
            // The token is injected server-side once basic auth has passed; the
            // server refuses to start a stream without it.
            socket = io({ auth: { token: window.ADMIN_TOKEN || '' } });

            socket.on('connect', () => {
                console.log('Connected to server');
            });

            socket.on('speechData', (data) => {
                sourceText.textContent = data.text;
                if (!data.isFinal) {
                    translatedText.textContent = '...'; // Translating
                }
            });

            socket.on('translationData', (data) => {
                sourceText.textContent = data.original;
                translatedText.textContent = data.translation;
            });

            socket.on('error', (err) => {
                console.error('Socket Error:', err);
                stopListening();
                statusText.textContent = 'Error: ' + err;
            });

            socket.on('serverError', (err) => {
                console.error('Server Error:', err);
                stopListening();
                statusText.textContent = 'API Error: ' + err;
                alert('API Error: ' + err);
            });
        }
    }

    async function startListening() {
        try {
            initSocket();
            
            const constraints = {
                audio: {
                    deviceId: micSelect.value ? { exact: micSelect.value } : undefined,
                    channelCount: 1,
                    sampleRate: 16000
                }
            };
            
            mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
            
            audioContext = new (window.AudioContext || window.webkitAudioContext)({
                sampleRate: 16000
            });

            // 16000 above is only a request. Safari and some devices hand back
            // their native rate instead, and audio sent under the wrong label is
            // transcribed as gibberish rather than rejected - so report whatever
            // we actually got and let the server describe the audio correctly.
            const actualSampleRate = Math.round(audioContext.sampleRate);
            if (actualSampleRate !== 16000) {
                console.warn(`Requested 16000 Hz but this browser gave ${actualSampleRate} Hz; telling the server to expect that rate.`);
            }

            const source = audioContext.createMediaStreamSource(mediaStream);
            
            // Note: ScriptProcessorNode is deprecated but still widely used for raw PCM extraction.
            // AudioWorklet is the modern approach but requires a separate file.
            processor = audioContext.createScriptProcessor(2048, 1, 1);
            
            processor.onaudioprocess = (e) => {
                if (!isListening) return;
                
                const inputData = e.inputBuffer.getChannelData(0);
                const pcm16Data = new Int16Array(inputData.length);
                for (let i = 0; i < inputData.length; i++) {
                    const s = Math.max(-1, Math.min(1, inputData[i]));
                    pcm16Data[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
                }
                
                if (socket && socket.connected) {
                    socket.emit('binaryData', pcm16Data.buffer);
                }
            };

            // Announce the stream before audio starts flowing, otherwise the
            // first chunks arrive with no config and are dropped.
            socket.emit('startGoogleCloudStream', {
                mode: modeSelect.value,
                sampleRate: actualSampleRate
            });

            source.connect(processor);
            processor.connect(audioContext.destination);

            startBtn.textContent = 'Stop Listening';
            startBtn.classList.add('active');
            statusDot.classList.add('active');
            statusText.textContent = `Listening (${modeSelect.options[modeSelect.selectedIndex].text})...`;
            subtitleContainer.classList.remove('hidden');
            sourceText.textContent = '...';
            translatedText.textContent = 'Waiting for speech...';
            
        } catch (err) {
            console.error('Error starting audio capture:', err);
            statusText.textContent = 'Microphone error: ' + err.message;
            isListening = false;
        }
    }

    function stopListening() {
        isListening = false; // keep the flag in sync when stopped by an error, not a click

        if (socket) {
            socket.emit('endGoogleCloudStream');
        }
        
        if (processor) {
            processor.disconnect();
        }
        
        if (audioContext) {
            audioContext.close();
        }
        
        if (mediaStream) {
            mediaStream.getTracks().forEach(track => track.stop());
        }

        startBtn.textContent = 'Start Live Subtitles';
        startBtn.classList.remove('active');
        statusDot.classList.remove('active');
        statusText.textContent = 'Ready to start';
        subtitleContainer.classList.add('hidden');
    }

    startBtn.addEventListener('click', () => {
        if (isListening) {
            stopListening();
        } else {
            isListening = true;
            startListening();
        }
    });

    fullscreenBtn.addEventListener('click', () => {
        if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen().catch(err => {
                console.error(`Error attempting to enable fullscreen: ${err.message}`);
            });
        } else {
            document.exitFullscreen();
        }
    });

    document.addEventListener('fullscreenchange', () => {
        if (document.fullscreenElement) {
            document.body.classList.add('fullscreen');
        } else {
            document.body.classList.remove('fullscreen');
        }
    });
});
