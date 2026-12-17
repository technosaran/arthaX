(function () {
  var checkTimer = null;

  function checkConnection() {
    if (navigator.onLine) {
      window.location.reload();
      return;
    }

    var btn = document.querySelector(".btn-retry");
    if (!btn) return;

    var originalText = btn.dataset.originalText || "Reconnect to ArthaX";
    btn.dataset.originalText = originalText;
    btn.innerText = "Still offline... Checking";
    btn.style.opacity = "0.7";

    if (checkTimer) clearTimeout(checkTimer);
    checkTimer = setTimeout(function () {
      btn.innerText = originalText;
      btn.style.opacity = "1";
      checkTimer = null;
    }, 1500);
  }

  document.addEventListener("DOMContentLoaded", function () {
    var btn = document.querySelector(".btn-retry");
    if (btn) {
      btn.addEventListener("click", checkConnection);
    }
  });

  window.addEventListener("online", function () {
    window.location.reload();
  });
})();
