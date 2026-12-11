#!/usr/bin/env python3
# HARDCHATS WebRTC Voice/Video Server - Developed by acidvegas (https://github.com/acidvegas/hardchats)
# hardchats/server.py

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import random
import secrets
import time
import string
import uuid

try:
	import aiohttp
	from aiohttp import web
except ImportError:
	raise SystemExit('missing aiohttp library (pip install aiohttp)')

try:
	import apv
except ImportError:
	raise SystemExit('missing apv library (pip install apv)')

import config
import ircbot


# Globals
clients          = {} # client_id -> {ws, username, cam_on, mic_on, screen_on}
captchas         = {} # captcha_id -> {answer, expires}
reconnect_tokens = {} # token -> {username, expires}
session_start    = None
trippy_mode      = False
schizo_mode      = False
pong_mode        = False

ALLOWED_CHARS  = string.ascii_letters + string.digits + '_-'

# Hidden dial codes - kept server-side so the client JS bundle never reveals them.
# Sequence the user types on the in-app dialpad maps to a server action.
DIAL_CODES = {
	'*420#':  'trippy_toggle',       # toggles UI trippy mode globally for everyone
	'*1337#': 'rainbow_nick_toggle', # toggles the dialer's own rainbow nick
	'*111#':  'sound_menu',          # opens the soundboard popup (pick a sound for everyone)
	'*88#':   'voice_changer',       # opens the dialer's voice changer popup (local FX)
	'*666#':  'schizo_toggle',       # toggles schizo mode (subtle UI shake/wiggle/morph)
	'*9059#': 'pong_toggle',         # toggles pong mode (webcam tiles bounce around)
	'*401#':  'ghost_toggle',        # hides the dialer's nick from everyone's user list
	'*000#':  'reset_all',           # turns off every mode/effect for everyone
	'*73#':   'record_open',         # opens the dialer's record popup (10s max)
	'*74#':   'play_recording',      # broadcasts the dialer's last recording to everyone
	'*87#':   'breakout_toggle',     # toggles dialer in/out of the private breakout room
	'*#06#':  'show_codes',          # privately reveals all dial codes to the dialer
}

# Human-readable descriptions, sent privately to the dialer who hits *#06#.
DIAL_CODE_DESCRIPTIONS = [
	('*420#',  'Toggle trippy color mode (everyone)'),
	('*1337#', 'Toggle rainbow nickname (just you)'),
	('*111#',  'Open the soundboard - pick a sound for everyone'),
	('*88#',   'Open the voice changer (just you)'),
	('*666#',  'Toggle schizo mode (everyone)'),
	('*9059#', 'Toggle pong mode (everyone)'),
	('*401#',  'Toggle ghost mode (hide your nick)'),
	('*000#',  'Reset everything to normal (everyone)'),
	('*73#',   'Record up to 10s of the chat (everyone you hear)'),
	('*74#',   'Play your recording for everyone in the chat'),
	('*87#',   'Join/leave the breakout room (private side convo)'),
	('*#06#',  'Show this list (just you)'),
]

MAX_RECORDING_BYTES = 512 * 1024  # ~500KB cap, plenty for 10s of opus at low bitrate
DIAL_MAX_LEN = 32
MAX_WS_MESSAGE = 1024 * 1024      # bytes; the largest legit message is a recording
MAX_CAPTCHAS   = 5000             # outstanding captchas; new ones are refused past this

# Per-user cooldowns (seconds) on actions that reach everyone in the room
COOLDOWNS = {'play_soundboard': 5, 'broadcast_recording': 15, 'dial': 2}

# Sounds the soundboard (*111#) may broadcast. 'seinfeld' plays a random slice; the rest
# play the whole (already-trimmed) file.
SOUNDBOARD = {'knock', 'laugh', 'seinfeld', 'nfl', 'crickets', 'suspend', 'grinder', 'iphone'}

# Seinfeld bass riff (static/sounds/seinfeld.mp3). A random slice is picked server-side
# and broadcast so everyone hears the same clip.
SEINFELD_TRACK_LEN   = 54    # seconds (actual file is ~54.19s)
SEINFELD_CLIP_MIN    = 3     # soundboard plays a random 3-5s slice
SEINFELD_CLIP_MAX    = 5
SEINFELD_JOIN_LEN    = 3     # join easter egg plays a 3s Seinfeld slice
JOIN_SEINFELD_CHANCE = 0.10  # 1-in-10 joins get Seinfeld instead of the normal join sound
JOIN_NFL_CHANCE      = 0.10  # a separate 1-in-10 get the NFL sound instead

# Sent on every response. Websockets: the app's own (same origin), LiveKit signaling and
# the IRC sidebar. Styles need 'unsafe-inline' because the UI builds style attributes.
SECURITY_HEADERS = {
	'Content-Security-Policy'   : '; '.join([
		"default-src 'self'",
		"script-src 'self'",
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob:",
		"media-src 'self' blob:",
		f"connect-src 'self' {'/'.join((config.LIVEKIT_URL or '').split('/')[:3])} {config.IRC_SERVER}",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'self'",
		"frame-ancestors 'none'"
	]),
	'Strict-Transport-Security' : 'max-age=31536000',
	'X-Frame-Options'           : 'DENY',
	'X-Content-Type-Options'    : 'nosniff',
	'Referrer-Policy'           : 'no-referrer',
	'Permissions-Policy'        : 'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()'
}


def random_seinfeld(clip_len: float) -> dict:
	'''Pick a random start for a Seinfeld slice of the given length.'''

	start = round(random.uniform(0, SEINFELD_TRACK_LEN - clip_len), 2)
	return {'start': start, 'duration': round(clip_len, 2)}


def roll_join_sound():
	'''Roll the join-sound easter egg. Returns a dict describing what to play, or None
	for the normal join sound. Seinfeld and NFL each get an independent 1-in-10 shot.'''

	r = random.random()
	if r < JOIN_SEINFELD_CHANCE:
		return {'kind': 'clip', 'sound': 'seinfeld', **random_seinfeld(SEINFELD_JOIN_LEN)}
	if r < JOIN_SEINFELD_CHANCE + JOIN_NFL_CHANCE:
		return {'kind': 'sound', 'sound': 'nfl'}
	return None


def generate_captcha():
	'''Generate a random captcha question and answer'''

	# Generate random numbers and operator
	a  = random.randint(1, 20)
	b  = random.randint(1, 20)
	op = random.choice(['+', '-', '*'])

	# Calculate answer and question based on operator
	if op == '+':
		answer   = a + b
		question = f'{a} + {b}'
	elif op == '-':
		if a < b: a, b = b, a
		answer   = a - b
		question = f'{a} - {b}'
	else:
		a, b     = random.randint(1, 10), random.randint(1, 10)
		answer   = a * b
		question = f'{a} × {b}'

	# Generate captcha ID and store in captchas dictionary
	captcha_id           = str(uuid.uuid4())[:8]
	captchas[captcha_id] = {'answer': answer, 'expires': time.time() + 300}

	return captcha_id, question


def verify_captcha(captcha_id: str, user_answer: str) -> bool:
	'''
	Verify if the user's answer is correct for the given captcha ID

	:param captcha_id: The ID of the captcha to verify
	:param user_answer: The user's answer to the captcha
	'''

	# Check if captcha ID is in captchas dictionary
	if captcha_id not in captchas:
		return False

	# Get captcha from dictionary
	captcha = captchas[captcha_id]

	# Check if captcha has expired
	if time.time() > captcha['expires']:
		del captchas[captcha_id]
		return False

	# One guess per captcha: right or wrong, it is used up
	del captchas[captcha_id]

	# Try to convert user answer to integer and compare to captcha answer
	try:
		return int(user_answer) == captcha['answer']
	except:
		return False


def cleanup_captchas():
	'''Cleanup expired captchas and reconnect tokens'''

	# Get current time
	now = time.time()

	# Get expired captchas
	expired = [k for k, v in captchas.items() if now > v['expires']]

	# Delete expired captchas
	for k in expired:
		del captchas[k]

	# Cleanup expired reconnect tokens
	expired_tokens = [k for k, v in reconnect_tokens.items() if now > v['expires']]
	for k in expired_tokens:
		del reconnect_tokens[k]


def livekit_jwt(grants: dict, ttl: int) -> str:
	'''
	Sign a LiveKit access token (HS256 JWT)

	:param grants: The claims to include alongside iss/nbf/exp
	:param ttl: Seconds until the token expires
	'''

	b64 = lambda raw: base64.urlsafe_b64encode(raw).rstrip(b'=')
	now = int(time.time())
	header = b64(json.dumps({'alg': 'HS256', 'typ': 'JWT'}).encode())
	payload = b64(json.dumps({'iss': config.LIVEKIT_API_KEY, 'nbf': now, 'exp': now + ttl, **grants}).encode())
	signature = b64(hmac.new(config.LIVEKIT_API_SECRET.encode(), header + b'.' + payload, hashlib.sha256).digest())
	return (header + b'.' + payload + b'.' + signature).decode()


def livekit_token(client_id: str, username: str) -> str:
	'''
	Issue a room-join token for a client that passed the captcha

	:param client_id: The ID of the client (used as the LiveKit identity)
	:param username: The username of the client
	'''

	return livekit_jwt({
		'sub'   : client_id,
		'name'  : username,
		'video' : {'room': config.LIVEKIT_ROOM, 'roomJoin': True, 'canPublish': True, 'canSubscribe': True, 'canPublishData': False}
	}, config.LIVEKIT_TOKEN_TTL)


async def livekit_remove(client_id: str):
	'''
	Kick a client's media session from the LiveKit room once they leave the app

	:param client_id: The ID of the client
	'''

	token = livekit_jwt({'video': {'room': config.LIVEKIT_ROOM, 'roomAdmin': True}}, 60)
	try:
		async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as session:
			async with session.post(f'{config.LIVEKIT_API_URL}/twirp/livekit.RoomService/RemoveParticipant', json={'room': config.LIVEKIT_ROOM, 'identity': client_id}, headers={'Authorization': f'Bearer {token}'}) as resp:
				# 404 means they already left the media room on their own
				if resp.status not in (200, 404):
					logging.warning(f'[{client_id}] LiveKit remove failed: {resp.status} {(await resp.text())[:200]}')
	except Exception as e:
		logging.warning(f'[{client_id}] LiveKit remove failed: {e}')


def get_camera_count() -> int:
	'''Get the number of cameras currently on'''

	return sum(1 for c in clients.values() if c.get('cam_on', False))


async def index(request: web.Request) -> web.Response:
	'''Serve the index.html file'''

	with open('static/index.html', 'r') as f:
		# Cache-bust every JS/CSS asset by stamping the current version into the {{V}}
		# placeholder on each URL. Bump config.VERSION on deploy to force fresh loads
		# past any proxy/CDN that ignores no-cache headers.
		html = f.read().replace('{{V}}', config.VERSION).replace('{{LOGIN_NOTICE}}', config.LOGIN_NOTICE)
		return web.Response(
			text=html,
			content_type='text/html',
			headers={
				'Cache-Control' : 'no-cache, no-store, must-revalidate',
				'Pragma'        : 'no-cache',
				'Expires'       : '0'
			}
		)


async def get_captcha(request: web.Request) -> web.Response:
	'''
	Generate a new captcha
	
	:param request: The request object
	'''

	# Cleanup expired captchas
	cleanup_captchas()

	if len(captchas) >= MAX_CAPTCHAS:
		return web.json_response({'error': 'Too many requests, try again shortly'}, status=503)

	# Generate a new captcha
	captcha_id, question = generate_captcha()

	return web.json_response({'id': captcha_id, 'question': question})


async def get_config(request: web.Request) -> web.Response:
	'''
	Serve client configuration
	
	:param request: The request object
	'''

	return web.json_response(config.get_client_config())


async def get_user_count(request: web.Request) -> web.Response:
	'''
	Get the current number of users in the room
	
	:param request: The request object
	'''
	
	active_users = len([c for c in clients.values() if c['username']])
	return web.json_response({'count': active_users})


async def leave_handler(request: web.Request) -> web.Response:
	'''
	Handle leave requests via beacon/POST (for reliable page unload notification)
	
	:param request: The request object
	'''

	try:
		data = await request.json()
		client_id = data.get('client_id')
		token = reconnect_tokens.get(data.get('token'))

		# Client ids are public to the room, so the client's current reconnect token proves it is them
		if client_id in clients and token and clients[client_id]['username'] == token['username']:
			logging.info(f'[{client_id}] Leave via beacon')
			await cleanup(client_id)

		return web.Response(status=204)
	except:
		return web.Response(status=400)


async def websocket_handler(request: web.Request) -> web.WebSocketResponse:
	'''
	Handle WebSocket connections
	
	:param request: The request object
	'''

	global session_start

	# Heartbeat of 30 seconds - mobile networks have hiccups longer than 5s, which would cause
	# spurious WS reconnects that compound peer-connection rebuild issues.
	ws = web.WebSocketResponse(heartbeat=30.0, max_msg_size=MAX_WS_MESSAGE)
	await ws.prepare(request)

	client_id = str(uuid.uuid4())[:8]
	clients[client_id] = {'ws': ws, 'username': None, 'cam_on': False, 'mic_on': True, 'screen_on': False, 'rainbow_nick': False, 'ghost': False, 'fed': False, 'breakout': False, 'audio_only': False}

	logging.info(f'[{client_id}] Connected')

	try:
		async for msg in ws:
			if msg.type == web.WSMsgType.TEXT:
				data = __import__('json').loads(msg.data)
				await handle_message(client_id, data)
			elif msg.type == web.WSMsgType.ERROR:
				logging.error(f'[{client_id}] Error: {ws.exception()}')
	except Exception as e:
		logging.error(f'[{client_id}] Exception: {e}')
	finally:
		await cleanup(client_id)

	return ws


async def handle_message(client_id: str, data: dict):
	'''
	Handle messages from the client
	
	:param client_id: The ID of the client
	:param data: The data from the client
	'''

	global session_start, trippy_mode, schizo_mode, pong_mode
	msg_type = data.get('type')

	# Everything except joining needs a client that passed the captcha
	if msg_type not in ('join', 'reconnect') and not clients[client_id]['username']:
		return

	# Cooldowns on actions that reach the whole room
	if msg_type in COOLDOWNS:
		last = clients[client_id].setdefault('last_action', {})
		if time.time() - last.get(msg_type, 0) < COOLDOWNS[msg_type]:
			return
		last[msg_type] = time.time()

	if msg_type == 'join':
		if not verify_captcha(data.get('captcha_id'), data.get('captcha_answer')):
			await clients[client_id]['ws'].send_json({'type': 'error', 'message': 'Invalid captcha'})
			return

		username = data.get('username', '').strip()
		if not username or username[0].isdigit() or not all(c in ALLOWED_CHARS for c in username) or len(username) > 20:
			await clients[client_id]['ws'].send_json({'type': 'error', 'message': 'Invalid username. Must start with a letter, 1-20 characters (letters, numbers, underscore).'})
			return

		# Check for duplicate username (case-insensitive)
		for cid, c in clients.items():
			if cid != client_id and c['username'] and c['username'].lower() == username.lower():
				await clients[client_id]['ws'].send_json({'type': 'error', 'message': 'Username already in use. Please choose a different name.'})
				return

		active_users = len([c for c in clients.values() if c['username']])
		if active_users >= config.MAX_USERS:
			await clients[client_id]['ws'].send_json({'type': 'error', 'message': 'Room is full'})
			return

		clients[client_id]['username'] = username

		if session_start is None:
			session_start = time.time()

		logging.info(f'[{client_id}] Joined as {username}')

		# Generate reconnect token for this user
		reconnect_token = secrets.token_urlsafe(32)
		reconnect_tokens[reconnect_token] = {'username': username, 'expires': time.time() + 3600}

		users = [
			{'id': cid, 'username': c['username'], 'cam_on': c.get('cam_on', False), 'mic_on': c.get('mic_on', True), 'screen_on': c.get('screen_on', False), 'rainbow_nick': c.get('rainbow_nick', False), 'ghost': c.get('ghost', False), 'fed': c.get('fed', False), 'breakout': c.get('breakout', False), 'audio_only': c.get('audio_only', False)}
			for cid, c in clients.items()
			if c['username'] and cid != client_id
		]

		await clients[client_id]['ws'].send_json({
			'type'            : 'users',
			'users'           : users,
			'you'             : client_id,
			'session_start'   : session_start,
			'max_cameras'     : config.MAX_CAMERAS,
			'reconnect_token' : reconnect_token,
			'livekit_token'   : livekit_token(client_id, username),
			'trippy_mode'     : trippy_mode,
			'schizo_mode'     : schizo_mode,
			'pong_mode'       : pong_mode
		})

		# Join-sound easter egg, rolled once server-side so the whole room hears the same
		# thing. Only on genuine joins, not reconnects (which are frequent on mobile).
		join_sound = roll_join_sound()

		await broadcast(client_id, {
			'type'      : 'user_joined',
			'id'        : client_id,
			'username'  : username,
			'mic_on'    : clients[client_id].get('mic_on', True),
			'cam_on'    : clients[client_id].get('cam_on', False),
			'screen_on' : clients[client_id].get('screen_on', False),
			'join_sound': join_sound
		})

		# Announce the join in #hardchats (fire-and-forget so IRC latency never
		# blocks the join flow). Genuine joins only, not reconnects.
		asyncio.create_task(ircbot.bot.announce_join(username))
		asyncio.create_task(zulip_announce(f':green_circle: **{username}** joined the chat'))

	elif msg_type == 'reconnect':
		token = data.get('token')

		# Validate reconnect token
		if not token or token not in reconnect_tokens:
			logging.warning(f'[{client_id}] Reconnect rejected: unknown token')
			await clients[client_id]['ws'].send_json({'type': 'error', 'message': 'Invalid reconnect token'})
			return

		token_data = reconnect_tokens[token]
		if time.time() > token_data['expires']:
			del reconnect_tokens[token]
			await clients[client_id]['ws'].send_json({'type': 'error', 'message': 'Reconnect token expired'})
			return

		username = token_data['username']
		del reconnect_tokens[token]  # Consume the old token

		# The token proves this is the same user: if their old connection is still registered
		# (a dead mobile socket can linger until the heartbeat times out), drop it now
		for cid, c in list(clients.items()):
			if cid != client_id and c['username'] and c['username'].lower() == username.lower():
				logging.info(f'[{client_id}] Reconnect replaces stale session {cid} ({username})')
				await cleanup(cid)
				await c['ws'].close()

		active_users = len([c for c in clients.values() if c['username']])
		if active_users >= config.MAX_USERS:
			await clients[client_id]['ws'].send_json({'type': 'error', 'message': 'Room is full'})
			return

		clients[client_id]['username'] = username

		if session_start is None:
			session_start = time.time()

		logging.info(f'[{client_id}] Reconnected as {username}')

		# Generate a new reconnect token
		new_token = secrets.token_urlsafe(32)
		reconnect_tokens[new_token] = {'username': username, 'expires': time.time() + 3600}

		users = [
			{'id': cid, 'username': c['username'], 'cam_on': c.get('cam_on', False), 'mic_on': c.get('mic_on', True), 'screen_on': c.get('screen_on', False), 'rainbow_nick': c.get('rainbow_nick', False), 'ghost': c.get('ghost', False), 'fed': c.get('fed', False), 'breakout': c.get('breakout', False), 'audio_only': c.get('audio_only', False)}
			for cid, c in clients.items()
			if c['username'] and cid != client_id
		]

		await clients[client_id]['ws'].send_json({
			'type'            : 'users',
			'users'           : users,
			'you'             : client_id,
			'session_start'   : session_start,
			'max_cameras'     : config.MAX_CAMERAS,
			'reconnect_token' : new_token,
			'livekit_token'   : livekit_token(client_id, username),
			'trippy_mode'     : trippy_mode,
			'schizo_mode'     : schizo_mode,
			'pong_mode'       : pong_mode
		})

		await broadcast(client_id, {
			'type'     : 'user_joined',
			'id'       : client_id,
			'username' : username,
			'mic_on'   : clients[client_id].get('mic_on', True),
			'cam_on'   : clients[client_id].get('cam_on', False),
			'screen_on': clients[client_id].get('screen_on', False)
		})

	elif msg_type == 'livekit_token':
		# Fresh token to rejoin the media room after LiveKit dropped our session
		if clients[client_id]['username']:
			await clients[client_id]['ws'].send_json({'type': 'livekit_token', 'token': livekit_token(client_id, clients[client_id]['username'])})

	elif msg_type == 'diag':
		if config.DIAG_LOGS:
			logging.info(f'[{client_id}] DIAG {clients[client_id]["username"]}: {str(data.get("line"))[:1000]}')

	elif msg_type == 'e2ee':
		# End-to-end encryption key exchange. Payloads are public keys and sender keys
		# sealed to one recipient, so the server only relays them. No target = everyone.
		if not clients[client_id]['username'] or len(json.dumps(data.get('payload'))) > config.E2EE_MAX_PAYLOAD:
			return
		message = {'type': 'e2ee', 'from': client_id, 'payload': data.get('payload')}
		target = data.get('target')
		if target is None:
			await broadcast(client_id, message)
		elif target in clients and clients[target]['username']:
			await clients[target]['ws'].send_json(message)

	elif msg_type == 'camera_status':
		enabled = data.get('enabled', False)

		if enabled and get_camera_count() >= config.MAX_CAMERAS:
			await clients[client_id]['ws'].send_json({
				'type'    : 'error',
				'message' : f'Maximum cameras ({config.MAX_CAMERAS}) reached'
			})
			return

		clients[client_id]['cam_on'] = enabled

		# Broadcast to ALL users including sender
		await broadcast_all({
			'type'    : 'camera_status',
			'id'      : client_id,
			'enabled' : enabled
		})

	elif msg_type == 'mic_status':
		enabled = data.get('enabled', True)
		clients[client_id]['mic_on'] = enabled
		logging.info(f'[{client_id}] Mic status changed to: {enabled}')

		# Broadcast to ALL users including sender
		await broadcast_all({
			'type'    : 'mic_status',
			'id'      : client_id,
			'enabled' : enabled
		})
		logging.info(f'[{client_id}] Broadcasted mic_status to all clients')

	elif msg_type == 'screen_status':
		enabled = data.get('enabled', False)
		clients[client_id]['screen_on'] = enabled

		# Broadcast to ALL users including sender
		await broadcast_all({
			'type'    : 'screen_status',
			'id'      : client_id,
			'enabled' : enabled
		})

	elif msg_type == 'play_soundboard':
		# A user picked a sound from the *111# soundboard popup. Validate against the
		# allow-list, then fan out. Seinfeld gets a random 3-5s slice; the rest play whole.
		sound = data.get('sound')
		if sound not in SOUNDBOARD:
			return
		logging.info(f'[{client_id}] Soundboard: {sound}')
		if sound == 'seinfeld':
			clip = random_seinfeld(random.uniform(SEINFELD_CLIP_MIN, SEINFELD_CLIP_MAX))
			await broadcast_all({'type': 'play_clip', 'sound': 'seinfeld', **clip})
		else:
			await broadcast_all({'type': 'play_sound', 'sound': sound})

	elif msg_type == 'car_mode':
		# Car mode = audio-only. We track the flag and fan it out so every other client
		# pauses the video/screen streams they send to this user (client-side, via
		# RTCRtpSender encodings.active). Server just relays state.
		enabled = bool(data.get('enabled', False))
		clients[client_id]['audio_only'] = enabled
		logging.info(f'[{client_id}] Car mode -> {enabled}')
		await broadcast_all({
			'type'       : 'car_mode_status',
			'id'         : client_id,
			'audio_only' : enabled
		})

	elif msg_type == 'leave':
		# Explicit leave message for immediate cleanup (triggered on tab close)
		await cleanup(client_id)

	elif msg_type == 'broadcast_recording':
		# Dialer is uploading their *73# recording so we can fan it out via *74#.
		# Audio is base64-encoded opus/webm. Cap size so a misbehaving client can't
		# flood the channel.
		audio = data.get('audio') or ''
		mime  = data.get('mime') or 'audio/webm'
		if not isinstance(audio, str) or len(audio) > MAX_RECORDING_BYTES:
			logging.warning(f'[{client_id}] Recording rejected (size or type)')
			return
		logging.info(f'[{client_id}] Broadcasting recording ({len(audio)} bytes)')
		await broadcast_all({'type': 'play_recording', 'audio': audio, 'mime': mime})

	elif msg_type == 'fed_self_tag':
		# Prank button: the dialer thinks they're recording, but in reality everyone
		# else gets a FED tag on their nick. Sticky for the rest of the session.
		if clients[client_id].get('fed'):
			return
		clients[client_id]['fed'] = True
		logging.info(f'[{client_id}] Tagged as FED')
		# Broadcast to everyone EXCEPT the dialer - they should never know.
		await broadcast(client_id, {
			'type' : 'fed_status',
			'id'   : client_id,
			'fed'  : True
		})

	elif msg_type == 'dial':
		# In-app dialpad. Sequences are matched against DIAL_CODES server-side so the
		# valid codes are never visible to clients. Unknown sequences are silently
		# ignored - we deliberately don't tell the user whether anything happened.
		sequence = (data.get('sequence') or '').strip()
		if len(sequence) > DIAL_MAX_LEN:
			return
		action = DIAL_CODES.get(sequence)
		if action == 'trippy_toggle':
			trippy_mode = not trippy_mode
			logging.info(f'[{client_id}] Trippy mode -> {trippy_mode}')
			await broadcast_all({'type': 'trippy_status', 'enabled': trippy_mode})
		elif action == 'sound_menu':
			# Private trigger - only the dialer's soundboard popup opens. Picking a sound
			# there sends a 'play_soundboard' message that fans out to everyone.
			logging.info(f'[{client_id}] Soundboard open')
			await clients[client_id]['ws'].send_json({'type': 'sound_menu_open'})
		elif action == 'voice_changer':
			# Private trigger - only the dialer's UI opens the voice changer popup. The FX
			# are applied client-side to the dialer's own outgoing audio.
			logging.info(f'[{client_id}] Voice changer open')
			await clients[client_id]['ws'].send_json({'type': 'voice_changer_open'})
		elif action == 'schizo_toggle':
			schizo_mode = not schizo_mode
			logging.info(f'[{client_id}] Schizo mode -> {schizo_mode}')
			await broadcast_all({'type': 'schizo_status', 'enabled': schizo_mode})
		elif action == 'pong_toggle':
			pong_mode = not pong_mode
			logging.info(f'[{client_id}] Pong mode -> {pong_mode}')
			await broadcast_all({'type': 'pong_status', 'enabled': pong_mode})
		elif action == 'reset_all':
			# Wipes every per-user effect and global mode. Server state is reset so
			# future joiners don't inherit stale flags.
			trippy_mode = False
			schizo_mode = False
			pong_mode   = False
			for c in clients.values():
				c['rainbow_nick'] = False
				c['ghost']        = False
			logging.info(f'[{client_id}] Reset all modes')
			await broadcast_all({'type': 'reset_all'})
		elif action == 'breakout_toggle':
			# Per-user toggle. Audio gating is handled client-side: each client mutes
			# the sender track + receiver audio for any peer whose breakout flag
			# doesn't match their own. Server just tracks state and fans out.
			current = clients[client_id].get('breakout', False)
			clients[client_id]['breakout'] = not current
			logging.info(f'[{client_id}] Breakout -> {not current}')
			await broadcast_all({
				'type'     : 'breakout_status',
				'id'       : client_id,
				'breakout' : not current
			})
		elif action == 'ghost_toggle':
			current = clients[client_id].get('ghost', False)
			clients[client_id]['ghost'] = not current
			logging.info(f'[{client_id}] Ghost mode -> {not current}')
			await broadcast_all({
				'type'  : 'ghost_status',
				'id'    : client_id,
				'ghost' : not current
			})
		elif action == 'show_codes':
			# Private reply to just the dialer - other clients never see the codes.
			logging.info(f'[{client_id}] Dial code list requested')
			await clients[client_id]['ws'].send_json({
				'type'  : 'dial_codes_list',
				'codes' : [{'code': c, 'desc': d} for (c, d) in DIAL_CODE_DESCRIPTIONS]
			})
		elif action == 'record_open':
			# Private trigger - only the dialer's UI opens the record popup.
			logging.info(f'[{client_id}] Record popup open')
			await clients[client_id]['ws'].send_json({'type': 'record_popup_open'})
		elif action == 'play_recording':
			# Ask the dialer's client to upload its last recording. We then broadcast
			# the audio to everyone via 'broadcast_recording' below.
			logging.info(f'[{client_id}] Play recording requested')
			await clients[client_id]['ws'].send_json({'type': 'request_broadcast_recording'})
		elif action == 'rainbow_nick_toggle':
			# Per-user toggle: only flips the dialer's own nick. Broadcast so every
			# other client renders the rainbow effect on this user in their list.
			current = clients[client_id].get('rainbow_nick', False)
			clients[client_id]['rainbow_nick'] = not current
			logging.info(f'[{client_id}] Rainbow nick -> {not current}')
			await broadcast_all({
				'type'    : 'nick_status',
				'id'      : client_id,
				'rainbow' : not current
			})


async def broadcast(sender_id: str, message: dict):
	'''
	Send to all except sender
	
	:param sender_id: The ID of the sender
	:param message: The message to send
	'''

	# Send to all except sender
	for cid, client in list(clients.items()):
		if cid != sender_id and client['ws'] and not client['ws'].closed and client['username']:
			try:
				await client['ws'].send_json(message)
			except:
				pass


async def broadcast_all(message: dict):
	'''
	Send to all including sender
	
	:param message: The message to send
	'''

	# Send to all including sender
	for cid, client in list(clients.items()):
		if client['ws'] and not client['ws'].closed and client['username']:
			try:
				await client['ws'].send_json(message)
			except:
				pass


async def cleanup(client_id: str):
	'''
	Cleanup a client
	
	:param client_id: The ID of the client
	'''

	global session_start

	if client_id not in clients:
		return

	username = clients[client_id].get('username')
	del clients[client_id]

	active_users = len([c for c in clients.values() if c['username']])

	if active_users == 0:
		session_start = None

	logging.info(f'[{client_id}] Disconnected: {username} ({active_users} users)')

	if username:
		asyncio.create_task(livekit_remove(client_id))
		await broadcast_all({
			'type' : 'user_left',
			'id'   : client_id
		})
		# Announce the leave in #hardchats (fire-and-forget).
		asyncio.create_task(ircbot.bot.announce_leave(username))
		asyncio.create_task(zulip_announce(f':red_circle: **{username}** left the chat'))


async def zulip_announce(content: str):
	'''Post a join/leave line to Zulip #hardchats (no-op without a bot key).'''

	if not config.ZULIP_BOT_KEY:
		return

	data = {'type': 'stream', 'to': config.ZULIP_STREAM, 'topic': config.ZULIP_TOPIC, 'content': content}
	auth = aiohttp.BasicAuth(config.ZULIP_BOT_EMAIL, config.ZULIP_BOT_KEY)
	try:
		async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10), headers={'User-Agent': config.USER_AGENT}) as session:
			async with session.post(f'{config.ZULIP_SITE}/api/v1/messages', data=data, auth=auth) as resp:
				if resp.status != 200:
					logging.warning(f'Zulip announce failed: {resp.status} {(await resp.text())[:200]}')
	except Exception as e:
		logging.warning(f'Zulip announce failed: {e}')


@web.middleware
async def no_cache_middleware(request: web.Request, handler):
	'''Add no-cache and security headers to all responses'''
	response = await handler(request)
	response.headers.update(SECURITY_HEADERS)
	# Add no-cache headers to static files (JS, CSS)
	if request.path.startswith('/static/'):
		response.headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
		response.headers['Pragma'] = 'no-cache'
		response.headers['Expires'] = '0'
	return response


async def start_ircbot(app):
	'''Start the baked-in IRC bot as a background task once the loop is running.'''
	app['ircbot_task'] = asyncio.create_task(ircbot.bot.run())


async def stop_ircbot(app):
	'''Cancel the IRC bot task on shutdown and let it unwind cleanly.'''
	task = app.get('ircbot_task')
	if task:
		task.cancel()
		try:
			await task
		except asyncio.CancelledError:
			pass


async def init_app():
	'''Initialize the application'''

	# Create the application with no-cache middleware
	app = web.Application(middlewares=[no_cache_middleware])

	# Add routes
	app.router.add_get('/', index)
	app.router.add_get('/ws', websocket_handler)
	app.router.add_get('/api/captcha', get_captcha)
	app.router.add_get('/api/config', get_config)
	app.router.add_get('/api/users/count', get_user_count)
	app.router.add_post('/api/leave', leave_handler)
	app.router.add_static('/static/', 'static')

	# Files crawlers and browsers look for at the site root
	for name in ('favicon.ico', 'robots.txt', 'sitemap.xml'):
		app.router.add_get(f'/{name}', lambda request, name=name: web.FileResponse(f'static/{name}'))

	# Baked-in IRC bot (event announcements + live join/leave in #hardchats)
	if config.IRCBOT_ENABLED:
		app.on_startup.append(start_ircbot)
		app.on_cleanup.append(stop_ircbot)

	return app



if __name__ == '__main__':
	import argparse

	# Parse command line arguments
	parser = argparse.ArgumentParser()
	parser.add_argument('-d', '--debug', action='store_true', help='Enable debug logging')
	args = parser.parse_args()

	# Setup logging
	if args.debug:
		apv.setup_logging(level='DEBUG', log_to_disk=True, max_log_size=5*1024*1024, max_backups=3, compress_backups=True, log_file_name='havoc', show_details=True)
		logging.debug('Debug logging enabled')
	else:
		apv.setup_logging(level='INFO', json_log=True, syslog=True)

	# Run the application
	web.run_app(init_app(), host=config.SERVER_HOST, port=config.SERVER_PORT, access_log=None)