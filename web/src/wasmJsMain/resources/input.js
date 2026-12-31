// Keyboard, gamepad and pointer facts for PlatformKeyboardNavigation.web.kt.
(() => {
  // Compose draws to a canvas inside a shadow root and types into a hidden field next to it.
  const focused = () => {
    let element = document.activeElement;
    while (element && element.shadowRoot && element.shadowRoot.activeElement) element = element.shadowRoot.activeElement;
    return element;
  };
  const canvas = () => {
    const app = document.getElementById('app');
    if (app.shadowRoot) return app.shadowRoot.querySelector('canvas');
    return app.querySelector('canvas') || [...app.children].map((child) => child.shadowRoot && child.shadowRoot.querySelector('canvas')).find(Boolean);
  };
  let replaying = false;
  const sounds = {};

  globalThis.nuvioInput = {
    isTyping: () => { const element = focused(); return Boolean(element && /^(INPUT|TEXTAREA)$/.test(element.tagName)); },

    // handler(key, ctrl or cmd, shift, alt) returns true when the app used the key.
    onKey(handler) {
      const listener = (event) => {
        if (replaying || event.isComposing) return;
        if (!handler(event.key, event.ctrlKey || event.metaKey, event.shiftKey, event.altKey)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      addEventListener('keydown', listener, true);
      return () => removeEventListener('keydown', listener, true);
    },

    pressEnter() {
      const target = canvas();
      if (!target) return;
      const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
      replaying = true;
      try {
        const element = focused();
        const to = element && element !== document.body ? element : target;
        to.dispatchEvent(new KeyboardEvent('keydown', init));
        to.dispatchEvent(new KeyboardEvent('keyup', init));
      } finally { replaying = false; }
    },

    // Hides the pointer until it is used again.
    hidePointer(onUsed) {
      document.documentElement.classList.add('no-pointer');
      const target = canvas();
      if (target) for (const type of ['pointerleave', 'mouseleave']) target.dispatchEvent(new MouseEvent(type));
      let start = null;
      const used = (event) => {
        if (event.type === 'pointermove') {
          start ??= [event.screenX, event.screenY];
          if (Math.hypot(event.screenX - start[0], event.screenY - start[1]) < 3) return;
        }
        onUsed();
      };
      const types = ['pointermove', 'pointerdown', 'wheel'];
      types.forEach((type) => addEventListener(type, used, { capture: true, passive: true }));
      return () => {
        document.documentElement.classList.remove('no-pointer');
        types.forEach((type) => removeEventListener(type, used, true));
      };
    },

    // Each pad as "index:button bits:left x,left y,right x,right y"; empty while the page is not in front.
    pads() {
      if (!navigator.getGamepads) return '';
      return [...navigator.getGamepads()].filter((pad) => pad && pad.connected && pad.mapping === 'standard').map((pad) => {
        const bits = pad.buttons.reduce((sum, button, index) => sum | (index < 17 && (button.pressed || button.value > 0.55) ? 1 << index : 0), 0);
        return `${pad.index}:${bits}:${pad.axes.slice(0, 4).map((axis) => axis.toFixed(3)).join(',')}`;
      }).join(';');
    },
    inFront: () => document.visibilityState === 'visible' && document.hasFocus(),

    sound(name) {
      const audio = (sounds[name] ??= new Audio(`/sounds/${name}.wav`));
      audio.volume = 0.18;
      audio.currentTime = 0;
      audio.play().catch(() => {});
    },
  };
})();
