export function render() {
  return `
<div class="req-pane" id="req-pane">

<div class="action-bar" role="toolbar" aria-label="Request actions">
  <button type="button" id="curlBtn" class="ghost action-btn">cURL</button>
</div>

<div class="req-tools">
<div class="tabs">
  <button type="button" class="tab active" data-pane="query">Query</button>
</div>
</div>

<div class="pane active" id="pane-query"></div>
`;
}
