(function () {
  'use strict';

  var form = document.getElementById('lookup-form');
  var input = document.getElementById('lookup-input');
  if (!form || !input) return;

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var raw = (input.value || '').trim();
    if (!raw) return;

    // Accept a full pasted URL: extract the last path segment.
    try {
      if (/^https?:\/\//i.test(raw)) {
        var url = new URL(raw);
        var segments = url.pathname.split('/').filter(Boolean);
        raw = decodeURIComponent(segments[segments.length - 1] || raw);
      }
    } catch (_) {
      /* keep the raw value */
    }

    // Human receipt codes look like RCP-0001 / LDN-0042 or a bare sequence.
    var isHumanCode = /^[A-Za-z]{2,10}-\d{1,6}$/.test(raw) || /^\d{1,6}$/.test(raw);
    var target = isHumanCode
      ? '/v/' + encodeURIComponent(raw.toUpperCase())
      : '/verify/' + encodeURIComponent(raw);

    window.location.href = target;
  });
})();
