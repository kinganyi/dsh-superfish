import { useEffect, useRef } from "react";

// Draw in CSS pixels. Only the centre and the tidal bands track the pane's aspect ratio.
// Paper theme paints a bright sea-blue wash; abyss theme keeps the deep-sea throb.
export function Currents({ theme = "paper" }: { readonly theme?: "paper" | "abyss" }) {
  const node = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = node.current;
    const c = el?.getContext("2d");
    if (!el || !c) return;
    const paper = theme === "paper";
    function paint() {
      if (!el || !c) return;
      const w = el.clientWidth, h = el.clientHeight, scale = Math.min(2, devicePixelRatio || 1);
      if (!w || !h) return;
      el.width = w * scale; el.height = h * scale; c.scale(scale, scale);
      let seed = 23;
      const random = () => ((seed = seed * 16807 % 2147483647) / 2147483647);
      c.fillStyle = paper ? "#F3F7FF" : "#041b2c";
      c.fillRect(0, 0, w, h);
      for (const b of [0, 1]) {
        const x = w * (b ? .75 : .25), y = h * .5, r = Math.min(w * .23, h * .43);
        const tone = paper
          ? (b ? "11,99,246" : "255,176,32")
          : (b ? "85,228,247" : "255,178,77");
        const grad = c.createRadialGradient(x, y, r * .07, x, y, r * 1.6);
        grad.addColorStop(0, paper ? (b ? "#D8E6FF" : "#FFEDC4") : (b ? "#0a5267" : "#484036"));
        grad.addColorStop(1, paper ? "rgba(243,247,255,0)" : "#051c2b00");
        c.fillStyle = grad; c.fillRect(0, 0, w, h);
        c.save(); c.translate(x, y);
        for (let j = 0; j < 4; j++) {
          c.beginPath();
          c.strokeStyle = "rgba(" + tone + "," + (paper ? ".13" : ".19") + ")";
          c.setLineDash(j % 2 ? [1, 7] : []); c.lineWidth = j % 2 ? 3 : .65;
          c.arc(0, 0, r * (.92 + j * .043), .8 * j, .8 * j + 4.7); c.stroke();
        }
        c.restore();
        for (let j = 0; j < 34; j++) {
          c.beginPath();
          c.strokeStyle = "rgba(" + tone + "," + (paper ? (j % 9 === 0 ? ".16" : ".055") : (j % 9 === 0 ? ".26" : ".095")) + ")";
          c.lineWidth = .72;
          for (let u = 0; u <= w + 6; u += 6) {
            const t = u / w;
            c.lineTo(u, h * (.5 + (b ? 1 : -1) * (.32 * Math.sin(t * 6.28 + .24 + j * .017) + .106 * Math.cos(t * 11 - j * .052))) + Math.sin(t * 9) * j * .7);
          }
          c.stroke();
        }
      }
      for (let n = 0; n < Math.min(2000, w * h / 750); n++) {
        c.fillStyle = paper
          ? "rgba(11,99,246," + (.06 + random() * .22) + ")"
          : "rgba(188,237,248," + (.08 + random() * .52) + ")";
        const r = .25 + random() ** 4 * 1.2; c.beginPath(); c.arc(w * random(), h * random(), r, 0, Math.PI * 2); c.fill();
      }
    }
    const observer = new ResizeObserver(paint); observer.observe(el); paint();
    return () => observer.disconnect();
  }, [theme]);
  return <canvas ref={node} className="n1k-ambient" aria-hidden="true" />;
}
