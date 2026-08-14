document.addEventListener('DOMContentLoaded', () => {
    const sourceText = document.getElementById('source-text');
    const translatedText = document.getElementById('translated-text');
    
    // Connect to WebSocket server
    const socket = io();

    socket.on('connect', () => {
        console.log('Connected to server for display');
        sourceText.textContent = 'Waiting for speech...';
        translatedText.textContent = '...';
    });

    socket.on('speechData', (data) => {
        sourceText.textContent = data.text;
        if (!data.isFinal) {
            // Keep the previous translation if the new sentence is just starting, or show dots
            if (translatedText.textContent === '...') {
                translatedText.textContent = '...';
            }
        }
    });

    socket.on('translationData', (data) => {
        sourceText.textContent = data.original;
        translatedText.textContent = data.translation;
    });

    socket.on('disconnect', () => {
        console.log('Disconnected from server');
        sourceText.textContent = 'Disconnected...';
        translatedText.textContent = '...';
    });
});
