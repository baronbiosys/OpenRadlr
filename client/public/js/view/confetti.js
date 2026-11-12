/** A confetti burst's pieces: where each flies (px from the middle), its turn, colour, size and delay. */

const COLOURS = ["#e24a88", "#b944d3", "#4a90e2", "#f5c518", "#e84040", "#ffffff"];

export function confettiPieces(count, random = Math.random) {
  return Array.from({ length: count }, () => {
    const angle = random() * Math.PI * 2;
    const distance = 120 + random() * 260;
    return {
      dx: Math.round(Math.cos(angle) * distance),
      // Upwards a little more than down, then gravity in the animation
      dy: Math.round(Math.sin(angle) * distance * 0.8 - 60),
      turn: Math.round((random() - 0.5) * 1440),
      colour: COLOURS[Math.floor(random() * COLOURS.length)],
      size: 6 + Math.round(random() * 6),
      delay: Math.round(random() * 120),
    };
  });
}
