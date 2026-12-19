// Okuma temposu: sayfayi okuyan bir insanin imlec hareketi ve kucuk kaydirmalari
// Okuma sekmesinin actigi sayfaya document_start'ta eklenir
// Hareket olculeri gercek bir okuma oturumunun kaydindan gelir

(function () {
  'use strict';

  // ─── 1. GERCEK INSAN MOUSE PATTERN VERILERI ────────────
  // Kaynak: 44dk gercek kullanici session'i — 3485 hareket, 30 tik
  const HUMAN = {
    speed: { min: 200, max: 5000, avg: 2508, median: 1750 },  // px/sec
    pause: { min: 500, max: 30000, avg: 5000 },                // ms (cap'li)
    smoothness: 0.89,  // 0-1 arasi, 1 = tamamen duz
    segmentMoves: { min: 8, max: 80 },  // bir hareket segmentindeki adim sayisi
    jitter: { x: 2.5, y: 2.5 },         // piksel cinsinden dogal titrema
  };

  // ─── 2. INSANSI MOUSE HAREKETI ─────────────────────────
  function rand(a, b) { return a + Math.random() * (b - a); }
  function randGauss() {
    // Box-Muller — normal dagilim (insan hareketi gaussian'dir)
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  }

  function humanSpeed() {
    // Gaussian dagilim: median etrafinda yogun, bazen cok hizli/yavas
    const speed = HUMAN.speed.median + randGauss() * (HUMAN.speed.avg - HUMAN.speed.min);
    return Math.max(HUMAN.speed.min, Math.min(HUMAN.speed.max, speed));
  }

  function humanPause() {
    // Exponential dagilim: cogu duraklama kisa, bazen uzun (okuma)
    const base = HUMAN.pause.min;
    const lambda = 1 / (HUMAN.pause.avg - base);
    return base + Math.min(-Math.log(Math.random()) / lambda, HUMAN.pause.max);
  }

  function simulateMousePath(fromX, fromY, toX, toY) {
    const dist = Math.sqrt((toX - fromX) ** 2 + (toY - fromY) ** 2);
    if (dist < 5) return;

    const speed = humanSpeed(); // px/sec
    const duration = (dist / speed) * 1000; // ms
    const steps = Math.max(5, Math.floor(duration / rand(12, 25))); // adim arasi 12-25ms

    // Kontrol noktasi — bezier egrisi icin (insan duz gitmez)
    const cx = (fromX + toX) / 2 + randGauss() * dist * 0.15 * (1 - HUMAN.smoothness);
    const cy = (fromY + toY) / 2 + randGauss() * dist * 0.15 * (1 - HUMAN.smoothness);

    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      // Quadratic bezier: P = (1-t)²P0 + 2(1-t)tP1 + t²P2
      const x = (1 - t) ** 2 * fromX + 2 * (1 - t) * t * cx + t ** 2 * toX;
      const y = (1 - t) ** 2 * fromY + 2 * (1 - t) * t * cy + t ** 2 * toY;

      // Dogal jitter — gaussian
      const jx = x + randGauss() * HUMAN.jitter.x;
      const jy = y + randGauss() * HUMAN.jitter.y;

      setTimeout(() => {
        document.dispatchEvent(new MouseEvent('mousemove', {
          clientX: jx, clientY: jy, bubbles: true,
        }));
      }, i * (duration / steps));
    }
  }

  // ─── 3. INSANSI DAVRANIS DONGUSU ──────────────────────
  function startHumanBehavior() {
    let curX = rand(100, window.innerWidth * 0.6);
    let curY = rand(100, window.innerHeight * 0.4);

    function doAction() {
      const action = Math.random();

      if (action < 0.55) {
        // Mouse hareketi — ekranda rastgele noktaya (en sik)
        const targetX = rand(30, window.innerWidth - 30);
        const targetY = rand(30, window.innerHeight - 30);
        simulateMousePath(curX, curY, targetX, targetY);
        curX = targetX; curY = targetY;

      } else if (action < 0.70) {
        // Elemana hover — link, baslik, paragraf
        const els = document.querySelectorAll('a, h1, h2, h3, p, img, button');
        if (els.length > 0) {
          const el = els[Math.floor(Math.random() * els.length)];
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            const targetX = rect.left + rand(5, rect.width - 5);
            const targetY = rect.top + rand(5, rect.height - 5);
            simulateMousePath(curX, curY, targetX, targetY);
            curX = targetX; curY = targetY;

            // Hover event
            setTimeout(() => {
              el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
              setTimeout(() => {
                el.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
              }, rand(200, 1200));
            }, 300);
          }
        }

      } else if (action < 0.85) {
        // Micro scroll — insansi okuma
        const delta = rand(-60, 120) * (Math.random() < 0.7 ? 1 : -1);
        window.scrollBy({ top: delta > 0 ? delta : delta * 0.5, behavior: 'smooth' });

      } else {
        // Duraklama — bir sey okuyormus gibi (hareket yok)
        // Sadece bekle, sonraki action'a gec
      }

      // Sonraki action zamani — insansi duraklama
      const nextDelay = humanPause();
      setTimeout(doAction, nextDelay);
    }

    // Ilk action 2-6sn sonra
    setTimeout(doAction, rand(2000, 6000));
  }

  // ─── 4. BASLAT ─────────────────────────────────────────
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startHumanBehavior);
  } else {
    startHumanBehavior();
  }
})();
