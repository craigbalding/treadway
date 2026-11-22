'use strict';

// Self-contained so inventory, transition predicates and consuming actions can
// use the same DOM visibility check inside their browser evaluation.
function isVisibleControl(element) {
  if (!element || ![...element.getClientRects()].some(r => r.width > 0 && r.height > 0)) return false;
  for (let node = element; node; node = node.parentElement) {
    if (node.hidden || node.getAttribute('aria-hidden') === 'true') return false;
    const style = getComputedStyle(node);
    if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) || Number(style.opacity) === 0) return false;
  }
  return true;
}

module.exports = {isVisibleControl};
