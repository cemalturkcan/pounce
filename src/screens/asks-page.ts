import type { ServerMessage } from "./messages.ts";

type Chosen = { type: "list"; chosen: number[] } | { type: "date" | "colour"; value: string };
type Verdict = "done" | "invalid" | "stale";
type Permission = "camera" | "microphone" | "location" | "notifications";
type Told = {
  passkey?: number;
  wants?: Permission[];
  link?: string;
  print?: true;
  picker?: true;
  ended?: number;
};

declare global {
  var pounceAnswer: (ask: number, answer: Chosen) => Verdict;
  var pouncePrinted: () => void;
}

export function watchPage(report: (text: string) => void, channel: string) {
  type Picker = { ask: number; field: Field; answer: (answer: Chosen) => Verdict };
  type Field = HTMLInputElement | HTMLSelectElement;
  type Asks = Extract<ServerMessage, { kind: "asks" }>["asks"];
  type Report = Told | { ask: number; asks: Asks } | { ended: number | undefined } | { used: true };
  const DATES = ["date", "datetime-local", "month", "time", "week"] as const;
  const WEB = /^(https?|about|blob|data|javascript|file|ftp|filesystem|view-source|chrome.*):$/;
  const NO_VALUE = new Set(["button", "file", "image", "reset", "submit"]);
  let last = 0;
  let picker: Picker | undefined;
  let watching: ReturnType<typeof setInterval> | undefined;
  const tell = (message: Report) => report(JSON.stringify(message));

  function end(field?: EventTarget | null) {
    if (!picker || (field && picker.field !== field)) return;
    clearInterval(watching);
    tell({ ended: picker.ask });
    picker = undefined;
  }

  function open(field: Field, asks: Asks, answer: Picker["answer"]) {
    end();
    tell({ used: true });
    last += 1;
    picker = { ask: last, field, answer };
    tell({ ask: last, asks });
    watching = setInterval(() => {
      if (field.matches(":disabled") || !field.checkVisibility()) end(field);
    }, 200);
  }

  function changed(field: Field, apply: () => void) {
    end();
    apply();
    field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
    return "done" as const;
  }

  const look = {
    dropsDown(field: HTMLSelectElement) {
      if (getComputedStyle(field).appearance === "base-select") return false;
      return field.multiple ? field.getAttribute("size") === "1" : field.size <= 1;
    },
    usable(option: HTMLOptionElement | undefined) {
      return option !== undefined && !option.disabled && !option.closest("optgroup")?.disabled;
    },
    fieldOf: (event: Event) => event.composedPath()[0],
    takesValue(target: EventTarget | null | undefined) {
      if (target instanceof HTMLInputElement) return !NO_VALUE.has(target.type);
      return (
        target instanceof HTMLSelectElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      );
    },
  };

  function used(event: Event) {
    const field = look.fieldOf(event);
    const label = field instanceof Element ? field.closest("label")?.control : undefined;
    if (event.isTrusted && (look.takesValue(field) || look.takesValue(label))) tell({ used: true });
  }

  let standing = new WeakSet<EventTarget>();
  const stood = (event: Event) => {
    if (event.target && standing.has(event.target)) event.preventDefault();
  };
  for (const type of ["mousedown", "keydown", "click"])
    window.addEventListener(
      type,
      (event) => {
        if (!event.isTrusted) return;
        standing = new WeakSet();
        for (const root of event.composedPath()) {
          if (!(root instanceof Document || root instanceof ShadowRoot)) continue;
          for (const field of root.querySelectorAll("input[type=file]")) {
            standing.add(field);
            field.addEventListener(`${channel}-stood`, stood);
          }
        }
      },
      true,
    );

  function openList(field: HTMLSelectElement) {
    const options = [...field.options].filter(
      (option) => getComputedStyle(option).display !== "none",
    );
    const { multiple } = field;
    open(
      field,
      {
        type: "list",
        multiple,
        options: options.map((option) => ({
          label: option.label,
          group: option.closest("optgroup")?.label ?? null,
          disabled: !look.usable(option),
          chosen: option.selected,
        })),
      },
      (answer) => {
        if (answer.type !== "list") return "invalid";
        const chosen = new Set(answer.chosen.map((position) => options[position]));
        const added = [...chosen].filter((option) => !option?.selected);
        if (!added.every(look.usable) || (!multiple && chosen.size > 1)) return "invalid";
        if ([...chosen].some((option) => option?.closest("select") !== field)) return "stale";
        const dropped = options.filter((option) => option.selected && !chosen.has(option));
        if (added.length === 0 && (!multiple || dropped.length === 0)) {
          end();
          return "done";
        }
        return changed(field, () => {
          for (const option of options)
            if (multiple || chosen.has(option)) option.selected = chosen.has(option);
        });
      },
    );
  }

  function openDate(field: HTMLInputElement, kind: (typeof DATES)[number]) {
    open(
      field,
      {
        type: "date",
        field: kind,
        value: field.value,
        min: field.getAttribute("min") || null,
        max: field.getAttribute("max") || null,
      },
      (answer) => {
        if (answer.type !== "date") return "invalid";
        const trial = document.createElement("input");
        trial.type = field.type;
        trial.min = field.min;
        trial.max = field.max;
        trial.value = answer.value;
        const { rangeUnderflow, rangeOverflow } = trial.validity;
        if ((answer.value && !trial.value) || rangeUnderflow || rangeOverflow) return "invalid";
        return changed(field, () => {
          field.value = answer.value;
        });
      },
    );
  }

  function openColour(field: HTMLInputElement) {
    open(field, { type: "colour", value: field.value }, (answer) => {
      if (answer.type !== "colour" || !/^#[\da-f]{6}$/i.test(answer.value)) return "invalid";
      return changed(field, () => {
        field.value = answer.value;
      });
    });
  }

  function openPicker(field: EventTarget | undefined) {
    if (field instanceof HTMLSelectElement) {
      if (field.disabled || !look.dropsDown(field)) return false;
      openList(field);
      return true;
    }
    if (!(field instanceof HTMLInputElement) || field.disabled || field.readOnly) return false;
    const kind = DATES.find((type) => type === field.type);
    if (kind) openDate(field, kind);
    else if (field.type === "color") openColour(field);
    else return false;
    return true;
  }

  window.addEventListener(
    "mousedown",
    (event) => {
      const field = look.fieldOf(event);
      if (picker && picker.field !== field) end();
      used(event);
      if (!event.isTrusted || event.button !== 0 || !(field instanceof HTMLSelectElement)) return;
      if (field.matches(":disabled") || !look.dropsDown(field)) return;
      event.preventDefault();
      field.focus({ preventScroll: true });
      openPicker(field);
    },
    true,
  );

  window.addEventListener(
    "keydown",
    (event) => {
      const field = look.fieldOf(event);
      used(event);
      if (event.key === "Escape") end(field);
      const steps = event.key === "ArrowDown" || event.key === "ArrowUp";
      const opens =
        event.key === "F4" ||
        (event.altKey && steps) ||
        (event.key === " " && !(field instanceof HTMLInputElement && field.type === "color"));
      if (event.isTrusted && opens && openPicker(field)) event.preventDefault();
    },
    true,
  );

  window.addEventListener(
    "keyup",
    (event) => {
      if (event.key === "Tab") used(event);
    },
    true,
  );

  window.addEventListener(
    "click",
    (event) => {
      const field = look.fieldOf(event);
      if (field instanceof HTMLInputElement) {
        const wanted = field.type === "color" ? navigator.userActivation.isActive : event.isTrusted;
        if (wanted && openPicker(field)) event.preventDefault();
        return;
      }
      const link = event
        .composedPath()
        .find((entry) => entry instanceof HTMLAnchorElement || entry instanceof HTMLAreaElement);
      if (!link?.href || !link.target || link.target === "_self" || WEB.test(link.protocol)) return;
      event.preventDefault();
      tell({ link: link.href });
    },
    true,
  );

  for (const type of ["input", "change"])
    window.addEventListener(
      type,
      (event) => {
        const field = look.fieldOf(event);
        end(field);
        if (type === "input") used(event);
        else if (field instanceof HTMLInputElement && field.type === "file") tell({ used: true });
      },
      true,
    );
  window.addEventListener(
    "blur",
    (event) => end(event.target === window ? undefined : event.target),
    true,
  );

  navigation.addEventListener("navigate", (event) => {
    if (!event.cancelable || WEB.test(new URL(event.destination.url).protocol)) return;
    event.preventDefault();
    tell({ link: event.destination.url });
  });

  const passkeys = new Map<number, number>();
  window.addEventListener(channel, (event) => {
    if (!(event instanceof CustomEvent)) return;
    const told: Told = JSON.parse(String(event.detail));
    if (told.picker) openPicker(look.fieldOf(event));
    else if (told.passkey) {
      last += 1;
      passkeys.set(told.passkey, last);
      tell({ ask: last, asks: { type: "passkey" } });
    } else if (told.ended) tell({ ended: passkeys.get(told.ended) });
    else tell(told);
  });

  globalThis.pounceAnswer = (ask, answer) =>
    picker?.ask === ask ? picker.answer(answer) : "stale";
  globalThis.pouncePrinted = () => dispatchEvent(new Event(`${channel}-printed`));
}

export function hookPage(channel: string, always: boolean) {
  const mark = Symbol.for(channel);
  if (mark in window) return;
  Object.defineProperty(window, mark, { value: [] });
  const DATES = new Set(["color", "date", "datetime-local", "month", "time", "week"]);
  const WEB = /^(https?|about|blob|data|javascript|file|ftp|filesystem|view-source|chrome.*):$/;
  const native = {
    CustomEvent,
    dispatch: Function.prototype.call.bind(EventTarget.prototype.dispatchEvent),
    json: JSON.stringify,
    query: navigator.permissions?.query.bind(navigator.permissions),
  };
  const tell = (message: Told, target: EventTarget = window) => {
    const detail = native.json(message);
    native.dispatch(
      target,
      new native.CustomEvent(channel, { detail, bubbles: true, composed: true }),
    );
  };

  async function granted(names: string[]) {
    if (always || !native.query) return false;
    try {
      const states = await Promise.all(
        // SAFETY: Chrome knows camera and microphone, which the type of the name leaves out.
        names.map((name) => native.query({ name: name as PermissionName })),
      );
      return states.every(({ state }) => state === "granted");
    } catch {
      return false;
    }
  }

  if (globalThis.MediaDevices) {
    MediaDevices.prototype.getDisplayMedia = new Proxy(MediaDevices.prototype.getDisplayMedia, {
      async apply() {
        throw new DOMException("Permission denied", "NotAllowedError");
      },
    });
    MediaDevices.prototype.getUserMedia = new Proxy(MediaDevices.prototype.getUserMedia, {
      async apply(target, thisArg, args: [MediaStreamConstraints?]) {
        const wants: ("camera" | "microphone")[] = [];
        if (args[0]?.video) wants.push("camera");
        if (args[0]?.audio) wants.push("microphone");
        if (!wants.length || (await granted(wants))) return target.apply(thisArg, args);
        tell({ wants });
        throw new DOMException("Permission denied", "NotAllowedError");
      },
    });
  }

  if (globalThis.Geolocation) {
    const place = Geolocation.prototype;
    const { getCurrentPosition, watchPosition, clearWatch } = place;
    const watches = new Map<number, number | undefined>();
    let lastWatch = 0;
    const refuse = (failed?: PositionErrorCallback | null) => {
      tell({ wants: ["location"] });
      const codes = { PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 } as const;
      const error: GeolocationPositionError = Object.create(
        GeolocationPositionError.prototype,
        Object.getOwnPropertyDescriptors({ code: 1, message: "User denied Geolocation", ...codes }),
      );
      failed?.(error);
    };
    place.getCurrentPosition = new Proxy(getCurrentPosition, {
      apply(target, thisArg, args: Parameters<Geolocation["getCurrentPosition"]>) {
        void granted(["geolocation"]).then((allowed) =>
          allowed ? target.apply(thisArg, args) : refuse(args[1]),
        );
      },
    });
    place.watchPosition = new Proxy(watchPosition, {
      apply(target, thisArg, args: Parameters<Geolocation["watchPosition"]>) {
        lastWatch += 1;
        const watch = lastWatch;
        watches.set(watch, undefined);
        void granted(["geolocation"]).then((allowed) => {
          if (!watches.has(watch)) return;
          if (allowed) watches.set(watch, target.apply(thisArg, args));
          else refuse(args[1]);
        });
        return watch;
      },
    });
    place.clearWatch = new Proxy(clearWatch, {
      apply(target, thisArg, [watch]: [number]) {
        const running = watches.get(watch);
        watches.delete(watch);
        if (running !== undefined) target.call(thisArg, running);
      },
    });
  }

  if (globalThis.Notification)
    Notification.requestPermission = new Proxy(Notification.requestPermission, {
      async apply(target, thisArg, args: [NotificationPermissionCallback?]) {
        if (await granted(["notifications"])) return target.apply(thisArg, args);
        tell({ wants: ["notifications"] });
        args[0]?.("denied");
        return "denied";
      },
    });

  if (globalThis.PushManager)
    PushManager.prototype.subscribe = new Proxy(PushManager.prototype.subscribe, {
      async apply(target, thisArg, args: [PushSubscriptionOptionsInit?]) {
        if (await granted(["notifications"])) return target.apply(thisArg, args);
        tell({ wants: ["notifications"] });
        throw new DOMException("Permission denied", "NotAllowedError");
      },
    });

  if (globalThis.CredentialsContainer) {
    let lastPasskey = 0;
    const during = async <Result>(
      options: CredentialRequestOptions | CredentialCreationOptions | undefined,
      run: () => Promise<Result>,
    ) => {
      if (!options?.publicKey || ("mediation" in options && options.mediation === "conditional"))
        return run();
      lastPasskey += 1;
      const passkey = lastPasskey;
      tell({ passkey });
      try {
        return await run();
      } finally {
        tell({ ended: passkey });
      }
    };
    const container = CredentialsContainer.prototype;
    container.get = new Proxy(container.get, {
      apply: (target, thisArg, args: [CredentialRequestOptions?]) =>
        during(args[0], () => target.apply(thisArg, args)),
    });
    container.create = new Proxy(container.create, {
      apply: (target, thisArg, args: [CredentialCreationOptions?]) =>
        during(args[0], () => target.apply(thisArg, args)),
    });
  }

  const pickers = (field: HTMLInputElement | HTMLSelectElement) =>
    field instanceof HTMLSelectElement ? !field.disabled : DATES.has(field.type) && !field.readOnly;
  for (const { prototype } of [HTMLInputElement, HTMLSelectElement]) {
    if (!("showPicker" in prototype)) continue;
    prototype.showPicker = new Proxy(prototype.showPicker, {
      apply(target, field: HTMLInputElement | HTMLSelectElement) {
        const opens = pickers(field) && !field.disabled && field.isConnected;
        if (opens && navigator.userActivation.isActive) tell({ picker: true }, field);
        else target.call(field);
      },
    });
  }

  window.open = new Proxy(window.open, {
    apply(target, thisArg, args: Parameters<typeof window.open>) {
      const address = args[0] ? URL.parse(args[0], document.baseURI) : null;
      if (!address || WEB.test(address.protocol)) return target.apply(thisArg, args);
      tell({ link: address.href });
      return null;
    },
  });

  let printing = false;
  let closing = false;
  window.print = new Proxy(window.print, {
    apply() {
      printing = true;
      tell({ print: true });
    },
  });
  window.close = new Proxy(window.close, {
    apply(target, thisArg) {
      if (printing) closing = true;
      else target.call(thisArg);
    },
  });
  window.addEventListener(`${channel}-printed`, () => {
    printing = false;
    if (closing) window.close();
  });
}
