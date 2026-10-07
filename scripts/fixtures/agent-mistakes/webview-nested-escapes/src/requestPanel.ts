export function render() {
  return `<script>
  function collectWs() {
    return {
      messages: $('ws-messages').value.split('\n').map(s => s).filter(s => s.trim() !== ''),
    };
  }
  function fillWs(ws) {
    $('ws-messages').value = (ws.messages || []).join('\n');
  }
  </script>`;
}
