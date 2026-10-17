// Star rating drawn as SVG (text stars render as emoji on some phones).
export const STAR = '<svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true"><path fill="currentColor" d="M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z"/></svg>';
export const stars = (n: number) =>
  `<span class="star-row" role="img" aria-label="${n} out of 5 stars">${STAR.repeat(n)}<span class="dim">${STAR.repeat(5 - n)}</span></span>`;
