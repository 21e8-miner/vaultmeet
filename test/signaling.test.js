import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { hostWithRoom, inviteGuest, joinRoom, openSocket, startServer } from './helpers.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Host in the room plus one invited guest who has been admitted from the waiting room. */
async function meetingWithGuest(server, { roomOptions = {}, inviteOptions = {} } = {}) {
  const { host, room } = await hostWithRoom(server, roomOptions);
  const hostJoin = await joinRoom(host, room);
  assert.equal(hostJoin.reply.type, 'joined');
  assert.equal(hostJoin.reply.isHost, true);

  const invited = await inviteGuest(server, host, room, { name: 'Pat Guest', ...inviteOptions });
  const guestJoin = await joinRoom(invited.guest, room);
  let joined = guestJoin.reply;
  if (joined.type === 'waiting-room') {
    hostJoin.socket.send({ type: 'admit-peer', targetPeerId: joined.selfPeerId });
    joined = await guestJoin.socket.next('joined');
  }
  assert.equal(joined?.type, 'joined');
  await hostJoin.socket.next('peer-joined');
  await hostJoin.socket.drain('waiting-updated', 100); // list with the guest, then empty again
  return {
    host,
    room,
    hostSocket: hostJoin.socket,
    hostPeerId: hostJoin.reply.selfPeerId,
    guest: invited.guest,
    rawCode: invited.rawCode,
    guestSocket: guestJoin.socket,
    guestPeerId: joined.selfPeerId,
    guestJoined: joined,
  };
}

describe('signaling', () => {
  let server;
  before(async () => {
    server = await startServer({ MAX_PARTICIPANTS: '3' });
  });
  after(() => server.stop());

  test('the socket needs a session, and refuses other sites', async () => {
    await assert.rejects(openSocket(server.baseUrl, ''), (err) => err.status === 401);
    const { host } = await hostWithRoom(server);
    await assert.rejects(
      openSocket(server.baseUrl, host.cookie, { origin: 'https://evil.example.test' }),
      (err) => err.status === 403
    );
    const ok = await openSocket(server.baseUrl, host.cookie, { origin: server.baseUrl });
    assert.ok(await ok.next('connected'));
    ok.close();
  });

  test('guests wait until the host admits them, and never receive account emails', async () => {
    const { host, room } = await hostWithRoom(server);
    const hostJoin = await joinRoom(host, room);

    const { guest } = await inviteGuest(server, host, room, { name: 'Pat Guest' });
    const guestJoin = await joinRoom(guest, room);
    assert.equal(guestJoin.reply.type, 'waiting-room');

    // Not admitted yet: nothing the guest sends reaches the meeting.
    guestJoin.socket.send({ type: 'chat', text: 'can anyone hear me?' });
    guestJoin.socket.send({ type: 'signal', targetPeerId: hostJoin.reply.selfPeerId, data: { candidate: { candidate: 'x' } } });
    assert.equal(await hostJoin.socket.next(['chat-message', 'signal'], 300), null);

    const waitingList = await hostJoin.socket.next('waiting-updated');
    assert.equal(waitingList.waiting[0].name, 'Pat Guest');

    hostJoin.socket.send({ type: 'admit-peer', targetPeerId: guestJoin.reply.selfPeerId });
    const joined = await guestJoin.socket.next('joined');
    assert.equal(joined.isHost, false);
    assert.equal(joined.participants.length, 2);
    assert.ok(!JSON.stringify(joined).includes('host@vaultmeet.local'), "the host's email must not be sent to guests");
    const peerJoined = await hostJoin.socket.next('peer-joined');
    assert.equal(peerJoined.participant.name, 'Pat Guest');
    assert.ok(!('email' in peerJoined.participant));
    hostJoin.socket.close();
    guestJoin.socket.close();
  });

  test('an admitted guest whose connection drops comes straight back, without the waiting room', async () => {
    const m = await meetingWithGuest(server);
    m.guestSocket.close();
    const left = await m.hostSocket.next('peer-left');
    assert.equal(left.peerId, m.guestPeerId);

    const again = await joinRoom(m.guest, m.room);
    assert.equal(again.reply.type, 'joined', 'no second trip through the waiting room');
    const back = await m.hostSocket.next('peer-joined');
    assert.equal(back.rejoined, true);
    assert.notEqual(back.participant.peerId, m.guestPeerId);

    const audit = await m.host.get(`/api/rooms/${m.room.id}/audit`);
    const admissions = audit.json.auditLogs.filter((l) => l.event === 'meeting.admitted');
    assert.equal(admissions.length, 1, 'a reconnect is not logged as a new admission');
    m.hostSocket.close();
    again.socket.close();
  });

  test('a guest who deliberately leaves has to be admitted again', async () => {
    const m = await meetingWithGuest(server);
    m.guestSocket.send({ type: 'leave' });
    assert.equal((await m.hostSocket.next('peer-left')).peerId, m.guestPeerId);
    m.guestSocket.close();

    const again = await joinRoom(m.guest, m.room);
    assert.equal(again.reply.type, 'waiting-room');
    m.hostSocket.close();
    again.socket.close();
  });

  test('a silently dead connection is replaced when the same session rejoins', async () => {
    const m = await meetingWithGuest(server);
    // The first socket is still open from the server's point of view.
    const second = await joinRoom(m.guest, m.room);
    assert.equal(second.reply.type, 'joined');
    const notice = await m.guestSocket.next('replaced');
    assert.ok(notice, 'the older connection is told it was replaced, so it does not fight to reconnect');
    assert.equal((await m.guestSocket.closed()).code, 4002);
    assert.equal((await m.hostSocket.next('peer-left')).peerId, m.guestPeerId);
    const joinedMsg = await m.hostSocket.next('peer-joined');
    assert.equal(joinedMsg.participant.peerId, second.reply.selfPeerId);
    m.hostSocket.close();
    second.socket.close();
  });

  test('someone the host removes cannot rejoin, even by reopening their link', async () => {
    const m = await meetingWithGuest(server);
    m.hostSocket.send({ type: 'host-remove-peer', targetPeerId: m.guestPeerId });
    assert.ok(await m.guestSocket.next('removed'));

    m.guestSocket.send({ type: 'join-room', roomId: m.room.id });
    const retry = await m.guestSocket.next(['joined', 'waiting-room', 'join-rejected']);
    assert.equal(retry.type, 'join-rejected');

    // Reopening the single-use link in the same browser issues a new session; still blocked.
    const reopened = await m.guest.post('/api/auth/redeem-code', { code: m.rawCode, displayName: 'Pat Guest' });
    assert.equal(reopened.status, 200);
    const afterReopen = await joinRoom(m.guest, m.room);
    assert.equal(afterReopen.reply.type, 'join-rejected');
    assert.equal(await m.hostSocket.next('waiting-updated', 300), null, 'the host is not asked again');

    // A fresh link from the host is the way back in.
    const fresh = await inviteGuest(server, m.host, m.room, { name: 'Pat Guest' });
    const freshJoin = await joinRoom(fresh.guest, m.room);
    assert.equal(freshJoin.reply.type, 'waiting-room');
    m.hostSocket.close();
    afterReopen.socket.close();
    freshJoin.socket.close();
  });

  test('someone the host declines cannot keep knocking', async () => {
    const { host, room } = await hostWithRoom(server);
    const hostJoin = await joinRoom(host, room);
    const { guest } = await inviteGuest(server, host, room, { name: 'Persistent' });
    const guestJoin = await joinRoom(guest, room);
    assert.equal(guestJoin.reply.type, 'waiting-room');
    hostJoin.socket.send({ type: 'deny-peer', targetPeerId: guestJoin.reply.selfPeerId });
    assert.ok(await guestJoin.socket.next('denied'));
    guestJoin.socket.send({ type: 'join-room', roomId: room.id });
    assert.equal((await guestJoin.socket.next(['joined', 'waiting-room', 'join-rejected'])).type, 'join-rejected');
    hostJoin.socket.close();
    guestJoin.socket.close();
  });

  test('only the host can use host controls', async () => {
    const m = await meetingWithGuest(server);
    m.guestSocket.send({ type: 'host-remove-peer', targetPeerId: m.hostPeerId });
    m.guestSocket.send({ type: 'host-mute-all' });
    m.guestSocket.send({ type: 'host-update-settings', locked: true, waitingRoomEnabled: false });
    m.guestSocket.send({ type: 'host-end-meeting' });
    assert.equal(await m.hostSocket.next(['removed', 'force-mute', 'room-settings-updated', 'meeting-ended'], 400), null);
    const lookup = await m.host.get(`/api/rooms/lookup/${m.room.code}`);
    assert.equal(lookup.json.room.locked, false);
    assert.equal(lookup.json.room.participantCount, 2);

    m.hostSocket.send({ type: 'host-mute-peer', targetPeerId: m.guestPeerId });
    assert.equal((await m.guestSocket.next('force-mute')).byName, 'Alex Rivera');
    m.hostSocket.send({ type: 'host-end-meeting' });
    assert.ok(await m.guestSocket.next('meeting-ended'));
    m.hostSocket.close();
    m.guestSocket.close();
  });

  test('WebRTC signals are relayed to the addressed peer with only the expected fields', async () => {
    const m = await meetingWithGuest(server);
    m.guestSocket.send({
      type: 'signal',
      targetPeerId: m.hostPeerId,
      data: { description: { type: 'offer', sdp: 'v=0\r\n', injected: 'x' }, extra: { big: 'payload' } },
    });
    const offer = await m.hostSocket.next('signal');
    assert.equal(offer.fromPeerId, m.guestPeerId);
    assert.deepEqual(offer.data, { description: { type: 'offer', sdp: 'v=0\r\n' } });

    m.guestSocket.send({
      type: 'signal',
      targetPeerId: m.hostPeerId,
      data: { candidate: { candidate: 'candidate:1 1 udp 1 192.0.2.1 9 typ host', sdpMid: '0', sdpMLineIndex: 0, junk: true } },
    });
    const candidate = await m.hostSocket.next('signal');
    assert.deepEqual(candidate.data.candidate, {
      candidate: 'candidate:1 1 udp 1 192.0.2.1 9 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
      usernameFragment: null,
    });

    for (const data of [null, 'text', {}, { description: { type: 'evil', sdp: 'x' } }, { description: { type: 'offer', sdp: 'x'.repeat(200_001) } }, { candidate: { candidate: 42 } }]) {
      m.guestSocket.send({ type: 'signal', targetPeerId: m.hostPeerId, data });
    }
    assert.equal(await m.hostSocket.next('signal', 300), null, 'malformed signals are dropped');
    m.hostSocket.close();
    m.guestSocket.close();
  });

  test('chat is delivered, direct messages stay private, and a flood is cut off', async () => {
    const m = await meetingWithGuest(server);
    const third = await inviteGuest(server, m.host, m.room, { name: 'Third Person', bypassWaitingRoom: true });
    const thirdJoin = await joinRoom(third.guest, m.room);
    assert.equal(thirdJoin.reply.type, 'joined', 'pre-approved links skip the waiting room');

    m.guestSocket.send({ type: 'chat', text: '  hello   everyone  ' });
    assert.equal((await m.hostSocket.next('chat-message')).message.text, 'hello everyone');
    assert.ok(await thirdJoin.socket.next('chat-message'));
    await m.guestSocket.next('chat-message');

    m.guestSocket.send({ type: 'chat', text: 'just for the host', toPeerId: m.hostPeerId });
    const dm = await m.hostSocket.next('chat-message');
    assert.equal(dm.message.isDirect, true);
    assert.equal(await thirdJoin.socket.next('chat-message', 300), null);
    await m.guestSocket.next('chat-message');

    for (let i = 0; i < 200; i++) m.guestSocket.send({ type: 'chat', text: `flood ${i}` });
    const delivered = await m.hostSocket.drain('chat-message', 400);
    assert.ok(delivered.length <= 8, `a burst of 200 delivered ${delivered.length} messages`);
    assert.ok(delivered.length >= 1);
    assert.equal((await m.guestSocket.next('rate-limited'))?.scope, 'chat');

    // Late joiners get room chat history, never other people's direct messages.
    assert.ok(!JSON.stringify(thirdJoin.reply.chatHistory).includes('just for the host'));
    m.hostSocket.close();
    m.guestSocket.close();
    thirdJoin.socket.close();
  });

  test('the room has a participant limit', async () => {
    const m = await meetingWithGuest(server); // host + guest = 2 of 3
    const third = await inviteGuest(server, m.host, m.room, { name: 'Third', bypassWaitingRoom: true });
    const thirdJoin = await joinRoom(third.guest, m.room);
    assert.equal(thirdJoin.reply.type, 'joined');

    const fourth = await inviteGuest(server, m.host, m.room, { name: 'Fourth', bypassWaitingRoom: true });
    const fourthJoin = await joinRoom(fourth.guest, m.room);
    assert.equal(fourthJoin.reply.type, 'join-rejected');
    assert.match(fourthJoin.reply.reason, /full/i);

    // Someone in the waiting room cannot be admitted past the limit either.
    const fifth = await inviteGuest(server, m.host, m.room, { name: 'Fifth' });
    const fifthJoin = await joinRoom(fifth.guest, m.room);
    assert.equal(fifthJoin.reply.type, 'waiting-room');
    m.hostSocket.send({ type: 'admit-peer', targetPeerId: fifthJoin.reply.selfPeerId });
    assert.match((await m.hostSocket.next('notice')).text, /full/i);
    assert.equal(await fifthJoin.socket.next('joined', 300), null);
    for (const s of [m.hostSocket, m.guestSocket, thirdJoin.socket, fourthJoin.socket, fifthJoin.socket]) s.close();
  });

  test('a recording is announced to everyone, including people who join later', async () => {
    const m = await meetingWithGuest(server);

    // Someone still in the waiting room cannot announce anything.
    const waitingGuest = await inviteGuest(server, m.host, m.room, { name: 'Still Waiting' });
    const waitingJoin = await joinRoom(waitingGuest.guest, m.room);
    assert.equal(waitingJoin.reply.type, 'waiting-room');
    waitingJoin.socket.send({ type: 'recording-state', active: true });
    assert.equal(await m.guestSocket.next('peer-recording-updated', 300), null);

    m.hostSocket.send({ type: 'recording-state', active: true });
    const started = await m.guestSocket.next('peer-recording-updated');
    assert.deepEqual(
      { peerId: started.peerId, name: started.name, recording: started.recording },
      { peerId: m.hostPeerId, name: 'Alex Rivera', recording: true }
    );
    m.hostSocket.send({ type: 'recording-state', active: true }); // repeat is not re-announced
    assert.equal(await m.guestSocket.next('peer-recording-updated', 300), null);

    const late = await inviteGuest(server, m.host, m.room, { name: 'Late Joiner', bypassWaitingRoom: true });
    const lateJoin = await joinRoom(late.guest, m.room);
    assert.equal(lateJoin.reply.participants.find((p) => p.isHost).recording, true);
    assert.equal(lateJoin.reply.participants.find((p) => p.name === 'Pat Guest').recording, false);

    m.hostSocket.send({ type: 'recording-state', active: false });
    assert.equal((await lateJoin.socket.next('peer-recording-updated')).recording, false);

    const audit = await m.host.get(`/api/rooms/${m.room.id}/audit`);
    const events = audit.json.auditLogs.map((l) => l.event);
    assert.ok(events.includes('meeting.recording-started') && events.includes('meeting.recording-stopped'));
    for (const s of [m.hostSocket, m.guestSocket, waitingJoin.socket, lateJoin.socket]) s.close();
  });

  test('signing out ends the live connection and removes the participant', async () => {
    const m = await meetingWithGuest(server);
    await m.guest.post('/api/auth/logout');
    assert.ok(await m.guestSocket.next('session-ended'));
    assert.equal((await m.guestSocket.closed()).code, 4001);
    assert.equal((await m.hostSocket.next('peer-left')).peerId, m.guestPeerId);
    m.hostSocket.close();
  });

  test('a locked meeting turns away newcomers but not the host', async () => {
    const { host, room } = await hostWithRoom(server);
    const invited = await inviteGuest(server, host, room, { name: 'Early Link' });
    const hostJoin = await joinRoom(host, room);
    hostJoin.socket.send({ type: 'host-update-settings', locked: true });
    assert.equal((await hostJoin.socket.next('room-settings-updated')).room.locked, true);
    const guestJoin = await joinRoom(invited.guest, room);
    assert.equal(guestJoin.reply.type, 'join-rejected');
    hostJoin.socket.close();
    await pause(50);
    const hostAgain = await joinRoom(host, room);
    assert.equal(hostAgain.reply.type, 'joined');
    hostAgain.socket.close();
    guestJoin.socket.close();
  });

  test('an invite for one room does not open another', async () => {
    const { host, room } = await hostWithRoom(server);
    const other = (await host.post('/api/rooms', { title: 'Other Room', waitingRoomEnabled: false })).json.room;
    const { guest } = await inviteGuest(server, host, room, { name: 'Scoped' });
    const attempt = await joinRoom(guest, other);
    assert.equal(attempt.reply.type, 'join-rejected');
    attempt.socket.close();
  });
});
