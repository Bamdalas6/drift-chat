/* global io */
(() => {
  'use strict';

  const MAX_INTERESTS = 5;
  const NICKNAME_RE = /^[\p{L}\p{M}\p{N} _'-]{2,20}$/u; // same rule as the server
  // Only the profile and preferences are remembered on this device. Chats never are.
  const KEYS = {
    interests: 'drift.interests',
    agreed: 'drift.agreed',
    nickname: 'drift.nickname',
    country: 'drift.country',
    avatar: 'drift.avatar',
  };
  const STATUS = {
    idle: 'Not in a chat',
    searching: 'Looking for a stranger…',
    chatting: 'Chatting with a stranger',
    ended: 'Chat ended',
  };
  const NICK_WORDS = [
    ['Quiet', 'Sunny', 'Brave', 'Lucky', 'Gentle', 'Curious', 'Swift', 'Calm', 'Witty', 'Cosmic', 'Mellow', 'Bold', 'Clever', 'Breezy', 'Dreamy', 'Golden'],
    ['Otter', 'Falcon', 'Panda', 'Fox', 'Koala', 'Heron', 'Lynx', 'Dolphin', 'Owl', 'Tiger', 'Wren', 'Badger', 'Gecko', 'Puffin', 'Comet', 'Maple'],
  ];
  const SKIP_LABEL = { idle: 'New', searching: 'Stop', chatting: 'Skip', ended: 'New' };

  const $ = (sel) => document.querySelector(sel);
  const el = {
    welcome: $('#welcome'),
    chat: $('#chat'),
    banned: $('#banned'),
    startForm: $('#start-form'),
    consent: $('#consent'),
    startBtn: $('#start-btn'),
    nickname: $('#nickname'),
    nicknameField: $('#nickname-field'),
    nicknameError: $('#nickname-error'),
    randomNickname: $('#random-nickname'),
    country: $('#country'),
    countryField: $('#country-field'),
    countryError: $('#country-error'),
    countryFlag: $('#country-flag'),
    statusFlag: $('#status-flag'),
    statusAvatar: $('#status-avatar'),
    avatarBtn: $('#avatar-btn'),
    avatarPreview: $('#avatar-preview'),
    avatarDialog: $('#avatar-dialog'),
    avatarGrid: $('#avatar-grid'),
    avatarShuffle: $('#avatar-shuffle'),
    tagInput: $('#tag-input'),
    tagList: $('#tag-list'),
    interestInput: $('#interest-input'),
    log: $('#log'),
    typing: $('#typing'),
    status: $('#status'),
    statusText: $('#status-text'),
    skipBtn: $('#skip-btn'),
    skipLabel: $('#skip-label'),
    composer: $('#composer'),
    input: $('#input'),
    sendBtn: $('#send-btn'),
    reportBtn: $('#report-btn'),
    reportDialog: $('#report-dialog'),
    reportForm: $('#report-form'),
    reportSubmit: $('#report-submit'),
    rulesDialog: $('#rules-dialog'),
    homeBtn: $('#home-btn'),
  };

  const store = {
    get(key, fallback) {
      try {
        const value = localStorage.getItem(key);
        return value === null ? fallback : JSON.parse(value);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        /* private mode: fine */
      }
    },
  };

  let interests = (Array.isArray(store.get(KEYS.interests, [])) ? store.get(KEYS.interests, []) : [])
    .filter((t) => typeof t === 'string')
    .slice(0, MAX_INTERESTS);
  let state = 'idle'; // idle | searching | chatting | ended
  let partner = null; // { nickname, country, avatar } of the current or last stranger
  const countryNames = new Map(); // "NG" -> "Nigeria"
  const avatars = new Map(); // "fox" -> { id, emoji, label, hue }
  let myAvatar = '';
  let reportable = false; // is there someone (current or just-left) to report?
  let skipArmed = false;
  let skipTimer = 0;
  let typingSent = false;
  let typingTimer = 0;
  let typingHideTimer = 0;
  let lastSender = null;
  let unread = 0;
  let resumeSearch = false;
  let connectedOnce = false;
  const baseTitle = document.title;

  const socket = io();

  // ── Helpers ─────────────────────────────────────────────────────────
  const listFormat = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

  function notify(label) {
    if (!document.hidden) return;
    unread += 1;
    document.title = `(${unread}) ${label} · Drift`;
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      unread = 0;
      document.title = baseTitle;
    }
  });

  function showView(name) {
    el.welcome.hidden = name !== 'welcome';
    el.chat.hidden = name !== 'chat';
    el.banned.hidden = name !== 'banned';
  }

  const partnerName = () => (partner && partner.nickname) || 'Stranger';

  /** A flag image for an ISO country code, or a globe when the country isn't shared. */
  function flagNode(code, size) {
    if (!code) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'flag flag--globe');
      svg.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#globe');
      svg.append(use);
      return svg;
    }
    const img = document.createElement('img');
    img.className = size === 'lg' ? 'flag flag--lg' : 'flag';
    img.src = `/flags/${code.toLowerCase()}.svg`;
    img.alt = '';
    img.width = 20;
    img.height = 15;
    return img;
  }

  const countryLabel = (code) => (code ? countryNames.get(code) || code : 'Somewhere on Earth');

  function hueFor(text) {
    let hue = 0;
    for (const ch of text) hue = (hue * 31 + ch.codePointAt(0)) % 360;
    return hue;
  }

  /** An avatar circle: the chosen emoji, or the first letter of the name if it's unknown. */
  function avatarNode(id, size, fallbackName = '?') {
    const info = avatars.get(id);
    const span = document.createElement('span');
    span.className = `avatar avatar--${size}${info ? ' avatar--emoji' : ''}`;
    span.setAttribute('aria-hidden', 'true');
    span.textContent = info ? info.emoji : Array.from(fallbackName)[0].toUpperCase();
    span.style.setProperty('--hue', String(info ? info.hue : hueFor(fallbackName)));
    return span;
  }

  // ── Avatar picker ───────────────────────────────────────────────────
  function setMyAvatar(id) {
    if (!avatars.has(id)) return;
    myAvatar = id;
    store.set(KEYS.avatar, id);
    const info = avatars.get(id);
    const preview = avatarNode(id, 'field');
    preview.id = 'avatar-preview';
    el.avatarPreview.replaceWith(preview);
    el.avatarPreview = preview;
    el.avatarBtn.setAttribute('aria-label', `Avatar: ${info.label}. Change avatar`);
    el.avatarGrid.querySelectorAll('.avatar-option').forEach((btn) => {
      btn.setAttribute('aria-checked', String(btn.dataset.id === id));
    });
  }

  function randomAvatarId(except) {
    const ids = [...avatars.keys()].filter((id) => id !== except);
    return ids[Math.floor(Math.random() * ids.length)];
  }

  async function loadAvatars() {
    try {
      const list = await (await fetch('/avatars.json')).json();
      for (const a of list) {
        avatars.set(a.id, a);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'avatar-option';
        btn.dataset.id = a.id;
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-label', a.label);
        btn.setAttribute('aria-checked', 'false');
        btn.title = a.label;
        btn.append(avatarNode(a.id, 'option'));
        btn.addEventListener('click', () => setMyAvatar(a.id));
        el.avatarGrid.append(btn);
      }
    } catch {
      /* without the list everyone just gets an initial */
    }
    const saved = store.get(KEYS.avatar, '');
    setMyAvatar(avatars.has(saved) ? saved : randomAvatarId());
  }

  el.avatarBtn.addEventListener('click', () => {
    el.avatarDialog.showModal();
    const current = el.avatarGrid.querySelector('[aria-checked="true"]');
    if (current) current.focus();
  });
  el.avatarShuffle.addEventListener('click', () => {
    setMyAvatar(randomAvatarId(myAvatar));
    const current = el.avatarGrid.querySelector('[aria-checked="true"]');
    if (current) current.focus();
  });
  // Arrow keys move around the grid, like any radio group.
  el.avatarGrid.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 4, ArrowUp: -4 }[e.key];
    if (!step) return;
    e.preventDefault();
    const options = [...el.avatarGrid.querySelectorAll('.avatar-option')];
    const index = options.indexOf(document.activeElement);
    const next = options[(index + step + options.length) % options.length];
    next.focus();
    setMyAvatar(next.dataset.id);
  });

  // ── Nickname & country ──────────────────────────────────────────────
  function randomNickname() {
    const pick = (list) => list[Math.floor(Math.random() * list.length)];
    return pick(NICK_WORDS[0]) + pick(NICK_WORDS[1]);
  }

  function setFieldError(field, errorEl, message) {
    field.classList.toggle('field--invalid', Boolean(message));
    errorEl.textContent = message || '';
    errorEl.hidden = !message;
  }

  function nicknameProblem(value) {
    const name = value.replace(/\s+/g, ' ').trim();
    if (!name) return 'Choose a nickname.';
    if (name.length < 2) return 'Use at least 2 characters.';
    if (!NICKNAME_RE.test(name)) return 'Use letters, numbers, spaces, _ ’ or - only.';
    return '';
  }

  function renderCountryFlag() {
    const value = el.country.value;
    el.country.classList.toggle('is-empty', !value);
    el.countryFlag.replaceChildren(flagNode(value === 'none' || !value ? '' : value));
  }

  async function loadCountries() {
    try {
      const res = await fetch('/countries.json');
      const list = await res.json();
      list.sort((a, b) => a.name.localeCompare(b.name));
      const frag = document.createDocumentFragment();
      for (const { code, name } of list) {
        countryNames.set(code, name);
        const option = document.createElement('option');
        option.value = code;
        option.textContent = name;
        frag.append(option);
      }
      el.country.append(frag);
    } catch {
      /* the list failed to load: people can still choose "Prefer not to say" */
    }
    const saved = store.get(KEYS.country, '');
    if (saved === 'none' || countryNames.has(saved)) el.country.value = saved;
    renderCountryFlag();
  }

  el.nickname.value = typeof store.get(KEYS.nickname, '') === 'string' ? store.get(KEYS.nickname, '') : '';
  el.nickname.addEventListener('input', () => {
    if (el.nicknameField.classList.contains('field--invalid')) {
      setFieldError(el.nicknameField, el.nicknameError, nicknameProblem(el.nickname.value));
    }
  });
  el.randomNickname.addEventListener('click', () => {
    el.nickname.value = randomNickname();
    setFieldError(el.nicknameField, el.nicknameError, '');
    el.nickname.focus();
  });
  el.country.addEventListener('change', () => {
    renderCountryFlag();
    setFieldError(el.countryField, el.countryError, '');
  });

  // ── Interests ───────────────────────────────────────────────────────
  function saveInterests() {
    store.set(KEYS.interests, interests);
  }

  function renderTags() {
    el.tagList.replaceChildren(
      ...interests.map((tag, index) => {
        const li = document.createElement('li');
        li.className = 'tag';
        const label = document.createElement('span');
        label.textContent = tag;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'tag__remove';
        remove.textContent = '×';
        remove.setAttribute('aria-label', `Remove ${tag}`);
        remove.addEventListener('click', () => {
          interests.splice(index, 1);
          saveInterests();
          renderTags();
          el.interestInput.focus();
        });
        li.append(label, remove);
        return li;
      }),
    );
    const full = interests.length >= MAX_INTERESTS;
    el.interestInput.placeholder = full ? 'That’s 5. Remove one to add more.' : interests.length ? 'Add another…' : 'music, football, design…';
  }

  function addInterest(raw) {
    const tag = raw.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 24);
    if (!tag || interests.includes(tag) || interests.length >= MAX_INTERESTS) return;
    interests.push(tag);
    saveInterests();
    renderTags();
  }

  function flushInterestInput() {
    if (el.interestInput.value.trim()) addInterest(el.interestInput.value);
    el.interestInput.value = '';
  }

  el.interestInput.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ',') && el.interestInput.value.trim()) {
      e.preventDefault();
      flushInterestInput();
    } else if (e.key === ',') {
      e.preventDefault();
    } else if (e.key === 'Backspace' && !el.interestInput.value && interests.length) {
      interests.pop();
      saveInterests();
      renderTags();
    }
  });
  el.interestInput.addEventListener('blur', flushInterestInput);
  el.tagInput.addEventListener('click', (e) => {
    if (e.target === el.tagInput || e.target === el.tagList) el.interestInput.focus();
  });

  // ── Welcome form ────────────────────────────────────────────────────
  el.consent.checked = store.get(KEYS.agreed, false) === true;
  const syncStart = () => {
    el.startBtn.disabled = !el.consent.checked;
  };
  el.consent.addEventListener('change', () => {
    store.set(KEYS.agreed, el.consent.checked);
    syncStart();
  });
  el.startForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!el.consent.checked) return;
    const nickProblem = nicknameProblem(el.nickname.value);
    const countryProblem = el.country.value ? '' : 'Choose a country, or “Prefer not to say”.';
    setFieldError(el.nicknameField, el.nicknameError, nickProblem);
    setFieldError(el.countryField, el.countryError, countryProblem);
    if (nickProblem) return el.nickname.focus();
    if (countryProblem) return el.country.focus();

    el.nickname.value = el.nickname.value.replace(/\s+/g, ' ').trim();
    store.set(KEYS.nickname, el.nickname.value);
    store.set(KEYS.country, el.country.value);
    flushInterestInput();
    showView('chat');
    startSearch();
  });

  function profile() {
    return {
      nickname: el.nickname.value,
      country: el.country.value === 'none' ? '' : el.country.value,
      avatar: myAvatar,
    };
  }

  // ── Chat log ────────────────────────────────────────────────────────
  function clearLog() {
    el.log.replaceChildren(el.typing);
    lastSender = null;
    hideTyping();
  }

  function insert(node, forceScroll) {
    const { log } = el;
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 140;
    log.insertBefore(node, el.typing);
    if (forceScroll || nearBottom) log.scrollTop = log.scrollHeight;
  }

  function addSystem(text, variant) {
    const p = document.createElement('p');
    p.className = variant ? `sys sys--${variant}` : 'sys';
    p.textContent = text;
    insert(p, true);
    lastSender = null;
    return p;
  }

  function addAction(label, onClick) {
    el.log.querySelectorAll('.sys-action').forEach((node) => node.remove()); // only one at a time
    const wrap = document.createElement('div');
    wrap.className = 'sys-action';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn--primary';
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    wrap.append(btn);
    insert(wrap, true);
    lastSender = null;
    return btn;
  }

  function addSearching() {
    const wrap = document.createElement('div');
    wrap.className = 'searching';
    wrap.innerHTML =
      '<span class="radar" aria-hidden="true"><svg><use href="#logo"/></svg></span>' +
      '<div><p class="searching__title">Looking for someone to chat with…</p>' +
      '<p class="searching__sub">They could be anywhere in the world.</p></div>';
    insert(wrap, true);
  }

  function addMessage(who, text) {
    const row = document.createElement('div');
    row.className = `msg msg--${who}${lastSender === who ? ' msg--cont' : ''}`;
    const bubble = document.createElement('p');
    bubble.className = 'msg__bubble';
    bubble.title = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const speaker = document.createElement('span');
    speaker.className = 'sr-only';
    speaker.textContent = who === 'me' ? 'You: ' : `${partnerName()}: `;
    bubble.append(speaker, document.createTextNode(text)); // text only: never rendered as HTML
    if (who === 'them') row.append(avatarNode(partner && partner.avatar, 'sm', partnerName()));
    row.append(bubble);
    insert(row, who === 'me');
    lastSender = who;
    return row;
  }

  function showTyping() {
    clearTimeout(typingHideTimer);
    const wasHidden = el.typing.hidden;
    el.typing.hidden = false;
    if (wasHidden) {
      const { log } = el;
      if (log.scrollHeight - log.scrollTop - log.clientHeight < 200) log.scrollTop = log.scrollHeight;
    }
    typingHideTimer = setTimeout(hideTyping, 8000); // in case "stopped typing" never arrives
  }

  function hideTyping() {
    clearTimeout(typingHideTimer);
    el.typing.hidden = true;
  }

  // ── State ───────────────────────────────────────────────────────────
  function addMatchCard(shared) {
    const card = document.createElement('div');
    card.className = 'match';
    const avatar = avatarNode(partner.avatar, 'lg', partnerName());
    const name = document.createElement('p');
    name.className = 'match__name';
    name.textContent = partnerName();
    const place = document.createElement('p');
    place.className = 'match__place';
    place.append(flagNode(partner.country), document.createTextNode(countryLabel(partner.country)));
    card.append(avatar, name, place);
    insert(card, true);
    addSystem(
      shared && shared.length
        ? `You both like ${listFormat.format(shared)}. Say hi!`
        : `You’re now chatting with ${partnerName()}. Say hi!`,
      'ok',
    );
  }

  function setState(next) {
    state = next;
    const chatting = state === 'chatting';
    el.status.dataset.state = state;
    el.statusText.textContent = chatting ? partnerName() : STATUS[state];
    el.statusFlag.hidden = !chatting;
    el.statusFlag.replaceChildren(chatting ? flagNode(partner && partner.country) : '');
    el.statusAvatar.hidden = !chatting;
    el.statusAvatar.replaceChildren(chatting ? avatarNode(partner && partner.avatar, 'xs', partnerName()) : '');
    el.status.title = chatting ? `Chatting with ${partnerName()} · ${countryLabel(partner && partner.country)}` : '';
    el.input.disabled = !chatting;
    el.input.placeholder = chatting
      ? 'Type a message…'
      : state === 'searching'
        ? 'Waiting for a match…'
        : 'Start a new chat to send messages';
    el.sendBtn.disabled = !chatting || !el.input.value.trim();
    el.reportBtn.disabled = !(reportable && (state === 'chatting' || state === 'ended'));
    disarmSkip();
    if (chatting) el.input.focus();
  }

  function armSkip() {
    skipArmed = true;
    el.skipBtn.classList.add('is-armed');
    el.skipLabel.textContent = 'Sure?';
    clearTimeout(skipTimer);
    skipTimer = setTimeout(disarmSkip, 3000);
  }

  function disarmSkip() {
    skipArmed = false;
    clearTimeout(skipTimer);
    el.skipBtn.classList.remove('is-armed');
    el.skipLabel.textContent = SKIP_LABEL[state];
  }

  function startSearch() {
    stopTyping(false);
    clearLog();
    reportable = false;
    addSearching();
    setState('searching');
    socket.emit('find', { agreed: true, interests, ...profile() });
  }

  function onSkip() {
    if (state === 'chatting') {
      if (!skipArmed) return armSkip();
      return startSearch(); // the server ends the current chat before matching again
    }
    if (state === 'searching') {
      socket.emit('leave');
      clearLog();
      addSystem('Search stopped.');
      return setState('idle');
    }
    startSearch();
  }

  function endedByPartner(message) {
    hideTyping();
    stopTyping(false);
    addSystem(message, 'warn');
    setState('ended');
    addAction('Find a new stranger', startSearch);
  }

  el.skipBtn.addEventListener('click', onSkip);

  el.homeBtn.addEventListener('click', () => {
    if (state === 'chatting' || state === 'searching') socket.emit('leave');
    stopTyping(false);
    reportable = false;
    clearLog();
    setState('idle');
    showView('welcome');
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || el.chat.hidden || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    onSkip();
  });

  // ── Composer ────────────────────────────────────────────────────────
  function autosize() {
    el.input.style.height = 'auto';
    el.input.style.height = `${Math.min(el.input.scrollHeight, 160)}px`;
  }

  function stopTyping(emit) {
    clearTimeout(typingTimer);
    if (typingSent && emit) socket.emit('typing', false);
    typingSent = false;
  }

  el.input.addEventListener('input', () => {
    autosize();
    const hasText = Boolean(el.input.value.trim());
    el.sendBtn.disabled = state !== 'chatting' || !hasText;
    if (state !== 'chatting') return;
    if (!hasText) return stopTyping(true);
    if (!typingSent) {
      typingSent = true;
      socket.emit('typing', true);
    }
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => stopTyping(true), 2500);
  });

  el.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });

  el.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    send();
  });

  function send() {
    const text = el.input.value.trim();
    if (!text || state !== 'chatting') return;
    const row = addMessage('me', text);
    el.input.value = '';
    autosize();
    el.sendBtn.disabled = true;
    stopTyping(true);
    socket.timeout(8000).emit('message', text, (err, res) => {
      if (!err && res && res.ok) return;
      row.classList.add('msg--failed');
      if (state === 'chatting') addSystem((res && res.error) || 'That message wasn’t delivered.', 'warn');
    });
  }

  // ── Rules & report dialogs ──────────────────────────────────────────
  document.querySelectorAll('[data-open-rules]').forEach((btn) =>
    btn.addEventListener('click', () => el.rulesDialog.showModal()),
  );
  document.querySelectorAll('dialog [data-close]').forEach((btn) =>
    btn.addEventListener('click', () => btn.closest('dialog').close()),
  );
  document.querySelectorAll('dialog').forEach((dialog) =>
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) dialog.close(); // click on the backdrop
    }),
  );

  el.reportBtn.addEventListener('click', () => {
    el.reportForm.reset();
    el.reportSubmit.disabled = true;
    const chatting = state === 'chatting';
    el.reportSubmit.textContent = chatting ? 'Report and end chat' : 'Send report';
    $('#report-title').textContent = `Report ${partnerName()}`;
    $('#report-note').textContent = chatting
      ? 'The chat will end and you won’t be matched with them again.'
      : 'You won’t be matched with them again. Their messages from this chat are kept for review.';
    el.reportDialog.showModal();
  });
  el.reportForm.addEventListener('change', () => {
    el.reportSubmit.disabled = !new FormData(el.reportForm).get('reason');
  });
  el.reportForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const reason = new FormData(el.reportForm).get('reason');
    if (!reason) return;
    el.reportDialog.close();
    reportable = false;
    if (state === 'chatting') {
      hideTyping();
      stopTyping(false);
      addSystem('You ended the chat.');
    }
    setState('ended');
    socket.timeout(8000).emit('report', { reason }, (err, res) => {
      if (state !== 'ended') return; // they've already moved on
      if (err || !res || !res.ok) {
        addSystem((res && res.error) || 'The report couldn’t be sent. Please try again.', 'warn');
        return;
      }
      addSystem('Thanks for reporting. You won’t be matched with this person again.', 'ok');
      addAction('Find a new stranger', startSearch);
    });
  });

  // ── Socket events ───────────────────────────────────────────────────
  socket.on('online', (n) => {
    const text = Number.isFinite(n) ? n.toLocaleString() : '–';
    document.querySelectorAll('[data-online]').forEach((node) => {
      node.textContent = text;
    });
  });

  socket.on('matched', ({ shared, partner: who } = {}) => {
    clearLog();
    partner = {
      nickname: who && typeof who.nickname === 'string' && who.nickname ? who.nickname : 'Stranger',
      country: who && typeof who.country === 'string' ? who.country : '',
      avatar: who && typeof who.avatar === 'string' ? who.avatar : '',
    };
    el.typing.setAttribute('aria-label', `${partner.nickname} is typing`);
    reportable = true;
    addMatchCard(Array.isArray(shared) ? shared : []);
    setState('chatting');
    notify(`${partner.nickname} connected`);
  });

  socket.on('message', ({ text } = {}) => {
    if (state !== 'chatting' || typeof text !== 'string') return;
    hideTyping();
    addMessage('them', text);
    notify(`Message from ${partnerName()}`);
  });

  socket.on('typing', (isTyping) => {
    if (state !== 'chatting') return;
    if (isTyping) showTyping();
    else hideTyping();
  });

  socket.on('partner_left', () => {
    if (state !== 'chatting') return;
    endedByPartner(`${partnerName()} has left the chat.`);
    notify(`${partnerName()} left`);
  });

  socket.on('search_failed', ({ text } = {}) => {
    clearLog();
    if (text) addSystem(text, 'warn');
    setState('idle');
  });

  socket.on('banned', ({ until } = {}) => {
    const when = until ? new Date(until) : null;
    $('#banned-until').textContent = when
      ? when.toLocaleString([], { weekday: 'long', hour: '2-digit', minute: '2-digit' })
      : 'later';
    state = 'idle';
    showView('banned');
  });

  socket.on('connect', () => {
    if (connectedOnce && !el.chat.hidden) {
      if (resumeSearch) startSearch();
      else addSystem('Reconnected.', 'ok');
    }
    connectedOnce = true;
    resumeSearch = false;
  });

  socket.on('disconnect', () => {
    if (!el.banned.hidden) return;
    if (state === 'searching') {
      resumeSearch = true;
      clearLog();
      addSystem('Connection lost. Reconnecting…', 'warn');
      setState('idle');
    } else if (state === 'chatting') {
      reportable = false;
      endedByPartner('You were disconnected, so the chat ended.');
    }
  });

  // ── Closing the site wipes the chat ─────────────────────────────────
  // Chats only ever live in this open page. Leaving it clears the log, and if the
  // browser tries to restore the page from its back/forward cache we reload instead,
  // so an old conversation can never come back.
  window.addEventListener('pagehide', () => {
    clearLog();
    partner = null;
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) window.location.reload();
  });

  // ── Init ────────────────────────────────────────────────────────────
  renderTags();
  syncStart();
  setState('idle');
  loadCountries();
  loadAvatars();
})();
