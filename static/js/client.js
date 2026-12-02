// HardChats Client - Main Entry Point, Signaling & WebSocket
// Requires: state, $, send, validateUsername from state.js
// Requires: debug.js (console overrides loaded early)
// Requires: notifications.js (showNotification, playSound, requestNotificationPermission)
// Requires: settings.js (loadSettings, loadSavedUsername, saveUsername, loadSavedDevices)
// Requires: ui.js (updateUI)
// Requires: webrtc.js (setupLocalAudioAnalyser, teardownPeerAudio)
// Requires: livekit.js (loadLivekitConfig, connectLivekit, disconnectLivekit, ensurePeer, removePeer, applySubscriptionsAll, republishMic, syncOutgoingAudio)
// Requires: e2ee.js (handleE2EEMessage, rotateE2EEOnLeave)
// Requires: media.js (toggleMic, toggleCam, toggleScreen, toggleVolume, toggleDefcon)
// Requires: irc.js (initIrcListeners, toggleIrcSidebar, disconnectIrc)

document.addEventListener('DOMContentLoaded', async () => {
	// Load saved settings
	loadSettings();

	// Load saved username
	loadSavedUsername();

	// Load configuration from server first
	await loadConfig();

	$('connect-btn').addEventListener('click', connect);
	$('username').addEventListener('keypress', (e) => e.key === 'Enter' && $('captcha-answer').focus());
	$('captcha-answer').addEventListener('keypress', (e) => e.key === 'Enter' && connect());
	$('refresh-captcha').addEventListener('click', loadCaptcha);
	if (typeof initVoiceChangerListeners === 'function') initVoiceChangerListeners();
	$('mic-btn').addEventListener('click', toggleMic);
	$('cam-btn').addEventListener('click', toggleCam);
	$('flip-cam-btn')?.addEventListener('click', flipCamera);
	$('screen-btn').addEventListener('click', toggleScreen);
	$('screen-audio-btn').addEventListener('click', toggleScreenAudio);
	$('pip-btn').addEventListener('click', togglePip);
	$('volume-btn').addEventListener('click', toggleVolume);
	$('users-btn').addEventListener('click', toggleSidebar);
	$('close-sidebar').addEventListener('click', toggleSidebar);
	$('sidebar-overlay').addEventListener('click', closeSidebars);

	// IRC event listeners (from irc.js)
	initIrcListeners();

	// Dial keypad listeners (from dial.js)
	initDialListeners();
	initRecordingListeners();

	window.addEventListener('resize', () => {
		if (!state.maximizedPeer) updateVideoGrid();
	});

	// Keyboard shortcuts (ignore when typing in inputs)
	document.addEventListener('keydown', (e) => {
		// Don't trigger hotkeys when typing in input fields
		const tag = e.target.tagName.toLowerCase();
		if (tag === 'input' || tag === 'textarea' || e.target.isContentEditable) return;

		// Don't trigger hotkeys when modifier keys are held (allow Ctrl+C copy, etc.)
		if (e.ctrlKey || e.metaKey || e.altKey) return;

		const key = e.key.toLowerCase();
		if (key === 'm' && e.shiftKey) {
			toggleMic();
			toggleVolume();
		} else switch (key) {
			case 'm':
				toggleMic();
				break;
			case 's':
				toggleVolume();
				break;
			case 'u':
				toggleSidebar();
				break;
		}
	});

	// DEFCON mode button - support both click and touch for mobile
	const defconBtn = $('defcon-btn');
	defconBtn.addEventListener('click', toggleDefcon);
	defconBtn.addEventListener('touchend', (e) => {
		e.preventDefault();
		toggleDefcon();
	});
	
	// Debug button
	const debugBtn = $('debug-btn');
	if (debugBtn) {
		debugBtn.addEventListener('click', toggleDebugModal);
		debugBtn.addEventListener('touchend', (e) => {
			e.preventDefault();
			toggleDebugModal();
		});
	}

	// Hangup button - cleanly leaves and tries to close the tab.
	const hangupBtn = $('hangup-btn');
	if (hangupBtn) {
		const hangup = () => {
			try { send({ type: 'leave' }); } catch (e) {}
			try { state.ws?.close(); } catch (e) {}
			window.close();
			// window.close() is a no-op if the tab wasn't opened by script. As a
			// fallback, navigate away so they at least leave the chat surface.
			setTimeout(() => { try { location.href = 'about:blank'; } catch (e) {} }, 50);
		};
		hangupBtn.addEventListener('click', hangup);
		hangupBtn.addEventListener('touchend', (e) => { e.preventDefault(); hangup(); });
	}
	
	// Debug modal close button
	$('debug-close')?.addEventListener('click', closeDebugModal);
	$('debug-clear-logs')?.addEventListener('click', clearDebugLogs);
	$('debug-copy-logs')?.addEventListener('click', copyDebugLogs);
	$('debug-modal')?.addEventListener('click', (e) => {
		if (e.target.id === 'debug-modal') closeDebugModal();
	});

	// Resizable sidebars
	initSidebarResize();

	loadCaptcha();
	loadUserCount();

	// Refresh user count every 10 seconds while on login screen
	setInterval(() => {
		if (!$('login-screen').classList.contains('hidden')) {
			loadUserCount();
		}
	}, 10000);
});

// ========== CONFIG & LOGIN ==========

async function loadConfig() {
	try {
		const res = await fetch('api/config');
		const config = await res.json();

		// Load LiveKit config (from livekit.js)
		loadLivekitConfig(config);
		diagLogs = !!config.diag_logs;

		// Load IRC config (from irc.js)
		loadIrcConfig(config);

		// Store max values
		state.maxCameras = config.max_cameras;
		state.configLoaded = true;

		// Update footer with version and year
		if (config.version) {
			const footerVersion = $('footer-version');
			if (footerVersion) footerVersion.textContent = `v${config.version}`;
		}
		const footerYear = $('footer-year');
		if (footerYear) footerYear.textContent = new Date().getFullYear();

		console.log('[Config] Loaded successfully');
	} catch (e) {
		console.error('[Config] Failed to load:', e?.message || e);
	}
}

async function loadCaptcha() {
	try {
		const res = await fetch('api/captcha');
		const data = await res.json();
		state.captchaId = data.id;
		$('captcha-question').textContent = data.question + ' = ?';
		$('captcha-answer').value = '';
	} catch (e) {
		console.error('Captcha error:', e);
	}
}

async function loadUserCount() {
	try {
		const res = await fetch('api/users/count');
		const data = await res.json();
		const count = data.count || 0;
		const el = $('user-count-home');
		if (el) {
			if (count === 0) {
				el.textContent = 'No one is yapping yet. Be the first!';
			} else if (count === 1) {
				el.textContent = '1 person is yapping';
			} else {
				el.textContent = `${count} people are yapping`;
			}
		}
	} catch (e) {
		console.error('User count error:', e);
		const el = $('user-count-home');
		if (el) el.textContent = '';
	}
}

function showError(msg) {
	state.connecting = false;
	const el = $('login-error');
	el.textContent = msg;
	el.classList.remove('hidden');
	loadCaptcha();
}

// ========== CONNECTION ==========

async function connect() {
	// A second Connect tap would open a second socket, which then sends 'reconnect' with
	// the first one's token and gets it kicked
	if (state.connecting) return;
	const username = $('username').value.trim();
	const captchaAnswer = $('captcha-answer').value.trim();

	if (!username) return $('username').focus();
	if (!validateUsername(username)) {
		showError('Invalid username. Must start with a letter, 1-20 characters (letters, numbers, underscore).');
		return;
	}
	if (!captchaAnswer) return $('captcha-answer').focus();

	// Calls are end-to-end encrypted (e2ee.js) and never fall back to plaintext.
	if (!LivekitClient.isE2EESupported()) {
		showError('This browser does not support end-to-end encrypted calls. Use a current Chrome, Edge, Firefox or Safari.');
		return;
	}

	state.connecting = true;
	state.username = username;
	$('login-error').classList.add('hidden');

	// Create the shared AudioContext and start the playback primer SYNCHRONOUSLY,
	// before any await. Mobile browsers (Android Chrome, iOS Safari, Firefox Android)
	// gate audio playback behind transient user activation that disappears after the
	// first await. Doing this here means audio playback for peers works on first join
	// without requiring some other media event (like a remote camera turning on) to
	// later activate the page's audio session.
	getAudioCtx();
	startAudioPlaybackPrimer();

	try {
		// Check for saved device preferences
		const savedDevices = loadSavedDevices();
		const audioConstraints = getAudioConstraints(savedDevices?.micId, 'ideal');

		state.localStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });

		// Setup local audio analyser for speaking detection
		setupLocalAudioAnalyser();

		connectWebSocket(username, state.captchaId, captchaAnswer);

	} catch (err) {
		console.error('Media error:', err);
		showError(location.protocol === 'http:' ? 'HTTPS required!' : `Microphone error: ${err.message}`);
	}
}

function connectWebSocket(username, captchaId, captchaAnswer) {
	const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
	// Relative to the page so the app also works under a path prefix (e.g. /beta/).
	const ws = state.ws = new WebSocket(`${protocol}//${location.host}${location.pathname.replace(/[^/]*$/, '')}ws`);

	state.ws.onopen = () => {
		state.wsReconnectAttempts = 0; // Reset on successful connection
		flushDiag();
		state.rejoining = !!state.reconnectToken;

		if (state.reconnectToken) {
			// Reconnecting with token (no captcha needed)
			state.ws.send(JSON.stringify({
				type: 'reconnect',
				token: state.reconnectToken,
				username: state.username
			}));
			console.log('[WS] Reconnecting with token');
		} else {
			// Initial connection with captcha
			state.ws.send(JSON.stringify({
				type: 'join',
				username,
				captcha_id: captchaId,
				captcha_answer: captchaAnswer
			}));
		}
	};

	state.ws.onmessage = (e) => {
		const data = JSON.parse(e.data);
		if (data.type === 'mic_status' || data.type === 'screen_status') {
			console.log('[WS] Received status message:', data.type, data);
		}
		handleSignal(data);
	};

	state.ws.onclose = (e) => {
		console.log(`[WS] Disconnected (code: ${e.code}, reason: ${e.reason || 'none'})`);

		// A socket we already replaced (the server closes it when our newer one reconnects)
		if (ws !== state.ws) return;

		// Don't reconnect if intentional (page leave, etc.)
		if (state.intentionalDisconnect) return;

		// Don't reconnect if we don't have a reconnect token (never joined successfully)
		if (!state.reconnectToken) return;

		// Don't reconnect if we're on the login screen
		if (!$('login-screen').classList.contains('hidden')) return;

		// The server drops our media session along with this client id; leave it cleanly
		// now. The rejoin ('users') starts a new one.
		disconnectLivekit();
		attemptReconnect();
	};

	state.ws.onerror = (e) => console.error('[WS] Error:', e);
}

function attemptReconnect() {
	const maxAttempts = 10;
	if (state.wsReconnectAttempts >= maxAttempts) {
		console.log('[WS] Max reconnect attempts reached, giving up');
		return;
	}

	// Exponential backoff: 1s, 2s, 4s, 8s, ... capped at 30s
	const delay = Math.min(1000 * Math.pow(2, state.wsReconnectAttempts), 30000);
	state.wsReconnectAttempts++;

	console.log(`[WS] Reconnecting in ${delay / 1000}s (attempt ${state.wsReconnectAttempts}/${maxAttempts})`);

	state.wsReconnectTimer = setTimeout(() => {
		if (state.intentionalDisconnect) return;
		connectWebSocket(state.username, null, null);
	}, delay);
}

// ========== SIGNALING ==========

function handleSignal(data) {
	switch (data.type) {
		case 'error':
			console.warn('[WS] Server error:', data.message);
			// Rejoin refused (e.g. the server restarted and forgot our token): we are not in
			// the room any more, so start over from the login screen instead of a dead call.
			if (state.rejoining) {
				state.intentionalDisconnect = true;
				location.reload();
				break;
			}
			showError(data.message);
			break;

		case 'users':
			// If reconnecting, clean up existing peers first (connectLivekit below also
			// replaces the old media session, since our client id changed)
			if (state.myId) {
				console.log('[WS] Reconnected - cleaning up old peers');
				Object.keys(state.peers).forEach(removePeer);
				// Clear remote users but preserve local
				const localUser = state.users['local'];
				state.users = {};
				if (localUser) state.users['local'] = localUser;
			}

			state.rejoining = false;
			state.myId = data.you;
			state.sessionStart = data.session_start;
			state.maxCameras = data.max_cameras;
			state.reconnectToken = data.reconnect_token || null;

			// Adopt server's current dial-code modes (set by other users before we joined).
			setTrippyMode(!!data.trippy_mode);
			setSchizoMode(!!data.schizo_mode);
			setPongMode(!!data.pong_mode);

			// Save username on successful login
			saveUsername(state.username);

			$('login-screen').classList.add('hidden');
			$('chat-screen').classList.remove('hidden');

			$('sidebar').classList.remove('hidden');
			$('users-btn').classList.add('active');

			// Preserve local state on reconnect, or initialize
			if (!state.users['local']) {
				state.users['local'] = { username: state.username, camOn: state.camEnabled, micOn: state.micEnabled, screenOn: state.screenEnabled, rainbowNick: false, ghost: false, fed: false, breakout: false, speaking: false };
			}

			data.users.forEach(user => {
				state.users[user.id] = {
					username: user.username,
					camOn: user.cam_on,
					micOn: user.mic_on !== false,
					screenOn: user.screen_on || false,
					rainbowNick: !!user.rainbow_nick,
					ghost: !!user.ghost,
					fed: !!user.fed,
					breakout: !!user.breakout,
					audioOnly: !!user.audio_only,
					speaking: false
				};
				ensurePeer(user.id, user.username);
			});

			updateUI();

			connectLivekit(data.livekit_token).catch(e => console.error('[LiveKit] Connect failed:', e?.message || e));

			// If we joined with car mode on (persisted setting), apply audio-only.
			if (state.settings.carMode && typeof applyCarMode === 'function') applyCarMode();
			if (!state.timerStarted) {
				startTimer();
				state.timerStarted = true;
			}

			requestWakeLock();
			initMediaSession();

			// Request notification permission on join if enabled in settings
			if (state.settings.notifications) {
				requestNotificationPermission();
			}
			break;

		case 'user_joined':
			state.users[data.id] = {
				username: data.username,
				camOn: data.cam_on || false,
				micOn: data.mic_on !== false,
				screenOn: data.screen_on || false,
				breakout: false,
				speaking: false
			};
			ensurePeer(data.id, data.username);
			console.log('[Signal] user_joined:', data.id, 'micOn:', data.mic_on, 'state:', state.users[data.id]);
			updateUI();

			// Notification and sound. The server may roll a random join-sound easter egg
			// (Seinfeld slice or NFL); otherwise the normal join sound plays.
			showNotification('HardChats', `${data.username} joined the room`, 'user-join');
			if (data.join_sound && data.join_sound.kind === 'clip') {
				playSoundClip(data.join_sound.sound, data.join_sound.start, data.join_sound.duration);
			} else if (data.join_sound && data.join_sound.kind === 'sound') {
				playSound(data.join_sound.sound);
			} else {
				playSound('join');
			}
			break;

		case 'user_left':
			const leftUsername = state.users[data.id]?.username || 'Someone';

			// Immediately remove the user, and rotate our E2EE sender key so they can't
			// decrypt anything we send from now on
			removePeer(data.id);
			delete state.users[data.id];
			rotateE2EEOnLeave(data.id);

			if (state.maximizedPeer === data.id) {
				state.maximizedPeer = null;
			}

			updateUI();

			// Notification and sound
			showNotification('HardChats', `${leftUsername} left the room`, 'user-leave');
			playSound('leave');
			break;

		case 'e2ee':
			handleE2EEMessage(data.from, data.payload);
			break;

		case 'livekit_token':
			connectLivekit(data.token).catch(e => console.error('[LiveKit] Rejoin failed:', e?.message || e));
			break;

		case 'camera_status':
			if (data.id === state.myId) {
				state.users['local'].camOn = data.enabled;
			} else if (state.users[data.id]) {
				state.users[data.id].camOn = data.enabled;
				if (state.peers[data.id]) {
					state.peers[data.id].camOn = data.enabled;
				}
			}

			if (!data.enabled && state.maximizedPeer === data.id) {
				state.maximizedPeer = null;
			}

			updateUI();
			break;

		case 'mic_status':
			console.log('[Signal] mic_status received:', data);
			if (data.id === state.myId) {
				state.users['local'].micOn = data.enabled;
				console.log('[Signal] Updated local micOn to:', data.enabled);
			} else if (state.users[data.id]) {
				state.users[data.id].micOn = data.enabled;
				console.log('[Signal] Updated user', data.id, 'micOn to:', data.enabled);
			} else {
				console.log('[Signal] User not found for mic_status:', data.id, 'Known users:', Object.keys(state.users));
			}
			updateUI();
			break;

		case 'screen_status':
			console.log('[Signal] screen_status received:', data);
			if (data.id === state.myId) {
				state.users['local'].screenOn = data.enabled;
				console.log('[Signal] Updated local screenOn to:', data.enabled);
			} else if (state.users[data.id]) {
				state.users[data.id].screenOn = data.enabled;
				if (state.peers[data.id]) {
					state.peers[data.id].screenOn = data.enabled;
				}
				console.log('[Signal] Updated user', data.id, 'screenOn to:', data.enabled);
			} else {
				console.log('[Signal] User not found for screen_status:', data.id, 'Known users:', Object.keys(state.users));
			}
			updateUI();
			break;

		case 'trippy_status':
			setTrippyMode(!!data.enabled);
			break;

		case 'schizo_status':
			setSchizoMode(!!data.enabled);
			break;

		case 'pong_status':
			setPongMode(!!data.enabled);
			break;

		case 'play_sound':
			// Car mode silences dial-code sound effects (knock/laugh).
			if (state.settings.carMode) break;
			playSound(data.sound);
			break;

		case 'play_clip':
			// Random-slice sound (e.g. *212# Seinfeld). Same car-mode suppression.
			if (state.settings.carMode) break;
			playSoundClip(data.sound, data.start, data.duration);
			break;

		case 'reset_all':
			setTrippyMode(false);
			setSchizoMode(false);
			setPongMode(false);
			Object.values(state.users).forEach(u => {
				if (!u) return;
				u.rainbowNick = false;
				u.ghost = false;
			});
			updateUsersList();
			break;

		case 'dial_codes_list':
			showDialCodes(data.codes || []);
			break;

		case 'record_popup_open':
			openRecordModal();
			break;

		case 'voice_changer_open':
			openVoiceChanger();
			break;

		case 'sound_menu_open':
			openSoundMenu();
			break;

		case 'request_broadcast_recording':
			uploadRecording();
			break;

		case 'play_recording':
			// Car mode silences broadcast recordings too.
			if (state.settings.carMode) break;
			playBroadcastRecording(data.audio, data.mime);
			break;

		case 'car_mode_status':
			// Informational only: a car-mode user unsubscribes from video on their own end.
			if (state.users[data.id]) state.users[data.id].audioOnly = !!data.audio_only;
			break;

		case 'fed_status':
			// We never receive this for our own id (server filters).
			if (state.users[data.id]) state.users[data.id].fed = !!data.fed;
			updateUsersList();
			break;

		case 'ghost_status':
			if (data.id === state.myId) {
				if (state.users['local']) state.users['local'].ghost = !!data.ghost;
			} else if (state.users[data.id]) {
				state.users[data.id].ghost = !!data.ghost;
			}
			updateUsersList();
			break;

		case 'breakout_status':
			handleBreakoutStatus(data.id, !!data.breakout);
			break;

		case 'nick_status':
			// Per-user rainbow nick toggle. Server tells us when ANY user (including
			// us) flips theirs - we just mirror it into local state and re-render.
			if (data.id === state.myId) {
				if (state.users['local']) state.users['local'].rainbowNick = !!data.rainbow;
			} else if (state.users[data.id]) {
				state.users[data.id].rainbowNick = !!data.rainbow;
			}
			updateUsersList();
			break;

	}
}

// ========== BREAKOUT ROOM (*87#) ==========
//
// Per-user flag gates audio in both directions: if your breakout matches a peer's,
// you can hear each other. If not, both sides unsubscribe from each other's tracks at
// the SFU and mute the <audio> element. No video/screenshare while in breakout - we force-disable yours
// when you enter. Anyone in main lobby sees breakout users as muted (their audio
// gating already produces silence on this end). Not a security boundary - a
// determined client could re-enable everything locally.
function handleBreakoutStatus(userId, inBreakout) {
	const isMe = userId === state.myId;

	if (isMe) {
		if (state.users['local']) state.users['local'].breakout = inBreakout;

		// Entering breakout: kill your own video/screen feeds since breakout is
		// voice-only. Toggling out doesn't auto-restore anything - they re-enable
		// with the regular cam/screen buttons.
		if (inBreakout) {
			if (state.camEnabled && typeof toggleCam === 'function') toggleCam();
			if (state.screenEnabled && typeof toggleScreen === 'function') toggleScreen();
		}
	} else if (state.users[userId]) {
		state.users[userId].breakout = inBreakout;
	}

	applyBreakoutGatingAll();
	updateUI();
}

// Recomputes per-peer audio gating against the local breakout flag.
function applyBreakoutGatingAll() {
	syncOutgoingAudio();
	Object.keys(state.peers).forEach(applyBreakoutGatingForPeer);
}

function applyBreakoutGatingForPeer(peerId) {
	const peer = state.peers[peerId];
	if (!peer) return;
	const myBreakout = !!state.users['local']?.breakout;
	const theirBreakout = !!state.users[peerId]?.breakout;
	const canHear = myBreakout === theirBreakout;

	// What we receive from them is gated at the SFU (livekit.js applySubscription).
	applySubscriptionsFor(peerId);

	// Incoming: mute their <audio> element on our side. Per-user volume 0 is also applied
	// via .muted because iOS ignores audio.volume (read-only, always 1).
	if (peer.audioElement) {
		peer.audioElement.muted = !canHear || !state.volumeEnabled || (peer.volume ?? 100) === 0;
	}
	if (peer.screenAudioElement) {
		peer.screenAudioElement.muted = !canHear || !state.volumeEnabled || (peer.volume ?? 100) === 0;
	}

	peer.breakoutMuted = !canHear;
}

// ========== CAR MODE (audio-only) ==========
//
// Applied from the settings toggle (and re-applied on join if persisted on):
//  1. We unsubscribe from every video and screen track at the SFU, so none is sent to us.
//  2. Locally we hide all video (updateVideoGrid short-circuits on state.settings.carMode)
//     and suppress visual dial effects + their sounds.
//  3. We re-publish our mic with a low bitrate cap.
// car_mode is still broadcast so other clients know (state.users[id].audioOnly).

function applyCarMode() {
	const on = !!state.settings.carMode;
	send({ type: 'car_mode', enabled: on });
	// Re-render dial effects against the new car-mode value (setters gate on it).
	if (typeof setTrippyMode === 'function') setTrippyMode(state.trippyMode);
	if (typeof setSchizoMode === 'function') setSchizoMode(state.schizoMode);
	if (typeof setPongMode === 'function') setPongMode(state.pongMode);
	applySubscriptionsAll();
	republishMic().catch(e => console.warn('[CarMode] Mic re-publish failed:', e?.message || e));
	updateUI();
}

// ========== TIMER ==========

function startTimer() {
	setInterval(() => {
		if (!state.sessionStart) return;
		const elapsed = Math.floor(Date.now() / 1000 - state.sessionStart);
		const h = String(Math.floor(elapsed / 3600)).padStart(2, '0');
		const m = String(Math.floor((elapsed % 3600) / 60)).padStart(2, '0');
		const s = String(elapsed % 60).padStart(2, '0');
		$('session-timer').textContent = `${h}:${m}:${s}`;
	}, 1000);
}

// ========== SIDEBAR & LAYOUT ==========

function initSidebarResize() {
	// Users sidebar resize (right side)
	const sidebar = $('sidebar');
	const sidebarResize = $('sidebar-resize');

	if (sidebarResize) {
		let isResizing = false;
		let startX, startWidth;

		sidebarResize.addEventListener('mousedown', (e) => {
			isResizing = true;
			startX = e.clientX;
			startWidth = sidebar.offsetWidth;
			document.body.style.cursor = 'ew-resize';
			document.body.style.userSelect = 'none';
		});

		document.addEventListener('mousemove', (e) => {
			if (!isResizing) return;
			const diff = startX - e.clientX;
			const newWidth = Math.min(Math.max(startWidth + diff, 200), 500); // Min 200px, max 500px
			sidebar.style.width = newWidth + 'px';
		});

		document.addEventListener('mouseup', () => {
			if (isResizing) {
				isResizing = false;
				document.body.style.cursor = '';
				document.body.style.userSelect = '';
			}
		});
	}

	// IRC sidebar resize (left side)
	const ircSidebar = $('irc-sidebar');
	const ircResize = $('irc-resize');

	if (ircResize) {
		let isResizing = false;
		let startX, startWidth;

		ircResize.addEventListener('mousedown', (e) => {
			isResizing = true;
			startX = e.clientX;
			startWidth = ircSidebar.offsetWidth;
			document.body.style.cursor = 'ew-resize';
			document.body.style.userSelect = 'none';
		});

		document.addEventListener('mousemove', (e) => {
			if (!isResizing) return;
			const diff = e.clientX - startX;
			const newWidth = Math.min(Math.max(startWidth + diff, 250), 600); // Min 250px, max 600px
			ircSidebar.style.width = newWidth + 'px';
		});

		document.addEventListener('mouseup', () => {
			if (isResizing) {
				isResizing = false;
				document.body.style.cursor = '';
				document.body.style.userSelect = '';
			}
		});
	}
}

function toggleSidebar() {
	state.sidebarOpen = !state.sidebarOpen;
	const sidebar = $('sidebar');

	// Clear inline width when hiding so CSS takes effect properly
	if (!state.sidebarOpen) {
		sidebar.style.width = '';
	}

	sidebar.classList.toggle('hidden', !state.sidebarOpen);
	$('users-btn').classList.toggle('active', state.sidebarOpen);
	updateOverlay();
}

function closeSidebars() {
	// Close user sidebar
	if (state.sidebarOpen) {
		state.sidebarOpen = false;
		$('sidebar').style.width = ''; // Clear inline width
		$('sidebar').classList.add('hidden');
		$('users-btn').classList.remove('active');
	}
	// Close IRC sidebar
	if (state.irc.sidebarOpen) {
		state.irc.sidebarOpen = false;
		$('irc-sidebar').style.width = ''; // Clear inline width
		$('irc-sidebar').classList.add('collapsed');
		$('irc-toggle').classList.remove('active');
	}
	updateOverlay();
}

function updateOverlay() {
	// Show overlay on mobile when either sidebar is open
	const isMobile = window.innerWidth <= 768;
	const anySidebarOpen = state.sidebarOpen || state.irc.sidebarOpen;
	$('sidebar-overlay').classList.toggle('hidden', !(isMobile && anySidebarOpen));
}

// ========== PAGE LEAVE ==========

function handlePageLeave() {
	state.intentionalDisconnect = true;

	// Cancel any pending reconnect
	if (state.wsReconnectTimer) {
		clearTimeout(state.wsReconnectTimer);
		state.wsReconnectTimer = null;
	}

	// Disconnect from IRC
	disconnectIrc();

	// Use sendBeacon for reliable leave notification during page unload
	// This is more reliable than WebSocket send during beforeunload/pagehide
	// Must use Blob with application/json content-type for proper server parsing
	if (state.myId) {
		try {
			const data = new Blob([JSON.stringify({ client_id: state.myId, token: state.reconnectToken })], { type: 'application/json' });
			navigator.sendBeacon('api/leave', data);
		} catch (e) {
			// Fallback to WebSocket if sendBeacon fails
			if (state.ws?.readyState === WebSocket.OPEN) {
				try {
					state.ws.send(JSON.stringify({ type: 'leave' }));
				} catch (e2) {
					// Ignore errors during unload
				}
			}
		}
	}

	clearPersistentLocalVideos();
	disconnectLivekit();
	state.localStream?.getTracks().forEach(t => t.stop());
	state.screenStream?.getTracks().forEach(t => t.stop());
	Object.keys(state.peers).forEach(teardownPeerAudio);
	if (state.audioPrimer) {
		state.audioPrimer.srcObject = null;
		state.audioPrimer.remove();
		state.audioPrimer = null;
	}
	if (state.audioPrimerSource) {
		try { state.audioPrimerSource.stop(); } catch (e) {}
		state.audioPrimerSource = null;
	}
	if (state.audioCtx) {
		try { state.audioCtx.close(); } catch (e) {}
		state.audioCtx = null;
	}
	state.ws?.close();
}

// Use both events for better cross-browser/mobile support
window.onbeforeunload = handlePageLeave;
window.addEventListener('pagehide', handlePageLeave);

// A page restored from the back/forward cache already ran handlePageLeave (its call is
// gone), so load it fresh.
window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });

// Lifecycle events end up in the debug log (and DIAG_LOGS) to explain dropped sessions.
['beforeunload', 'pagehide', 'pageshow', 'freeze', 'resume', 'visibilitychange', 'online', 'offline'].forEach(type => {
	(type === 'freeze' || type === 'resume' || type === 'visibilitychange' ? document : window).addEventListener(type, (e) => {
		console.log(`[WS] page ${type}${e.persisted !== undefined ? ` persisted=${e.persisted}` : ''} visibility=${document.visibilityState}`);
	});
});

// Mobile browsers suspend the AudioContext when the tab/app is backgrounded. Resume on
// foreground so audio comes back without requiring the user to tap something.
document.addEventListener('visibilitychange', () => {
	if (document.visibilityState === 'visible' && state.audioCtx?.state === 'suspended') {
		state.audioCtx.resume().catch(() => {});
	}
	// The browser drops the wake lock whenever the page is hidden - take it back.
	if (document.visibilityState === 'visible' && state.myId && !state.intentionalDisconnect) {
		requestWakeLock();
	}
});

// ========== WAKE LOCK / MEDIA SESSION / PICTURE-IN-PICTURE ==========

let wakeLock = null;

// Keep the phone screen on while in a call.
async function requestWakeLock() {
	if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || wakeLock) return;
	try {
		wakeLock = await navigator.wakeLock.request('screen');
		wakeLock.addEventListener('release', () => { wakeLock = null; });
		console.log('[WakeLock] acquired');
	} catch (e) {
		console.warn('[WakeLock] request failed:', e?.message || e);
	}
}

// Call controls for the OS / browser media UI (Chrome's PiP window, media hub, etc).
// Unsupported actions throw, so each one is registered on its own.
function initMediaSession() {
	if (!('mediaSession' in navigator)) return;
	navigator.mediaSession.metadata = new MediaMetadata({ title: 'HARDCHATS', artist: 'hardchats.com' });
	const handlers = {
		togglemicrophone      : () => toggleMic(),
		togglecamera          : () => toggleCam(),
		hangup                : () => $('hangup-btn')?.click(),
		enterpictureinpicture : () => enterPip(),
	};
	for (const [action, handler] of Object.entries(handlers)) {
		try { navigator.mediaSession.setActionHandler(action, handler); } catch (e) {}
	}
	updateMediaSessionState();
}

function updateMediaSessionState() {
	if (!('mediaSession' in navigator)) return;
	Promise.resolve().then(() => navigator.mediaSession.setMicrophoneActive?.(state.micEnabled)).catch(() => {});
	Promise.resolve().then(() => navigator.mediaSession.setCameraActive?.(state.camEnabled)).catch(() => {});
}

// Picture-in-Picture uses one persistent hidden <video> kept fed with the most relevant
// remote video (maximized tile, else a screen share, else the first camera). The grid
// tiles are rebuilt on every UI update, which would close PiP, so they can't be used.
// Keeping it pre-fed lets enterPip() run synchronously inside the click (iOS needs that).
const PIP_SUPPORTED = !!(document.pictureInPictureEnabled ||
	document.createElement('video').webkitSupportsPresentationMode?.('picture-in-picture'));
let pipVideo = null;

function getPipStream() {
	if (state.settings.carMode) return null;
	const myBreakout = !!state.users['local']?.breakout;
	const tiles = [];
	Object.entries(state.peers).forEach(([id, peer]) => {
		if (peer.videoOff || !!state.users[id]?.breakout !== myBreakout) return;
		if (state.users[id]?.screenOn && peer.screenStream?.getVideoTracks().length > 0) tiles.push({ id: `${id}-screen`, stream: peer.screenStream, screen: true });
		if (state.users[id]?.camOn && peer.stream?.getVideoTracks().length > 0) tiles.push({ id, stream: peer.stream, screen: false });
	});
	const tile = tiles.find(t => t.id === state.maximizedPeer) || tiles.find(t => t.screen) || tiles[0];
	return tile ? tile.stream : null;
}

// Called from updateUI: retarget the PiP video and show/hide the PiP button.
function syncPip() {
	if (!PIP_SUPPORTED) return;
	const stream = getPipStream();
	if (!pipVideo) {
		pipVideo = document.createElement('video');
		pipVideo.id = 'pip-video';
		pipVideo.muted = true;
		pipVideo.autoplay = true;
		pipVideo.playsInline = true;
		($('peer-audio-container') || document.body).appendChild(pipVideo);
	}
	if (pipVideo.srcObject !== stream) {
		pipVideo.srcObject = stream;
		if (stream) pipVideo.play().catch(() => {});
	}
	if (!stream && document.pictureInPictureElement === pipVideo) {
		document.exitPictureInPicture().catch(() => {});
	}
	$('pip-btn').classList.toggle('hidden', !stream);
	$('pip-btn').classList.toggle('active', !!stream && document.pictureInPictureElement === pipVideo);
}

function enterPip() {
	if (!pipVideo?.srcObject) return;
	if (pipVideo.requestPictureInPicture) {
		pipVideo.requestPictureInPicture()
			.then(() => $('pip-btn').classList.add('active'))
			.catch(e => console.warn('[PiP] failed:', e?.message || e));
		pipVideo.addEventListener('leavepictureinpicture', () => $('pip-btn').classList.remove('active'), { once: true });
	} else if (pipVideo.webkitSetPresentationMode) {
		pipVideo.webkitSetPresentationMode('picture-in-picture');
	}
}

function togglePip() {
	if (document.pictureInPictureElement) {
		document.exitPictureInPicture().catch(() => {});
	} else {
		enterPip();
	}
}
