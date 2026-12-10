import type { BrowserContext } from 'playwright';
import { privateNames } from '../lang/text.ts';

/**
 * Privacy shield: runs inside every page and frame of the recording browser and blurs e-mail
 * addresses, the private names listed in station.env (REDACT_NAMES) and profile photos as soon as
 * they render. The screencast films the blurred page, so no frame that leaves the browser (stills
 * for the script model, the video) contains them. The OCR take check verifies it afterwards.
 */
export async function installShield(ctx: BrowserContext) {
  await ctx.addInitScript((names: string[]) => {
    const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
    const AVATAR = /(googleusercontent\.com\/(a|ogw)\/|gravatar\.com|\/avatar|profile[_-]?(photo|image|pic))/i;
    const ACCOUNT_LABEL = /(google account|profile picture|account:|signed in as)/i;
    const hit = (t: string | null | undefined) => !!t && (EMAIL.test(t) || names.some((n) => t.includes(n)));
    const blur = (el: Element | null, px = 10) => {
      if (!el || !(el instanceof HTMLElement) || el.dataset.aisShield) return;
      el.dataset.aisShield = '1';
      el.style.setProperty('filter', `blur(${px}px)`, 'important');
    };
    const scan = () => {
      const root = document.body;
      if (!root) return;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!hit(n.nodeValue)) continue;
        blur(n.parentElement);
        // The account row the address belongs to: its photo / logo goes too.
        const row = n.parentElement?.closest('[data-identifier],[data-email],li,[role="link"],[role="button"],[role="option"],a');
        if (row) for (const img of row.querySelectorAll('img, svg, canvas, [style*="background-image"]')) blur(img, 14);
      }
      for (const el of root.querySelectorAll('img, [style*="background-image"]')) {
        const src = (el as HTMLImageElement).currentSrc || (el as HTMLImageElement).src || (el as HTMLElement).style.backgroundImage;
        const r = el.getBoundingClientRect();
        // Small images served from Google's user-content host are profile photos (any URL form).
        const userPhoto = /lh\d+\.googleusercontent\.com/.test(src ?? '') && r.width > 0 && r.width <= 128 && r.height <= 128;
        if (userPhoto || AVATAR.test(src ?? '') || ACCOUNT_LABEL.test(el.getAttribute('alt') ?? '') || hit(el.getAttribute('alt'))) blur(el, 14);
      }
      for (const el of root.querySelectorAll('[aria-label],[title],input,textarea')) {
        const v = el.getAttribute('aria-label') ?? el.getAttribute('title') ?? (el as HTMLInputElement).value;
        if (hit(v)) blur(el);
        if (ACCOUNT_LABEL.test(el.getAttribute('aria-label') ?? '')) for (const img of el.querySelectorAll('img')) blur(img, 14);
      }
    };
    let queued = false;
    const later = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        scan();
      });
    };
    new MutationObserver(later).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['src', 'value', 'aria-label', 'style'] });
    document.addEventListener('DOMContentLoaded', scan);
    setInterval(scan, 500);
  }, privateNames());
}
