import { useEffect, useRef, useState } from 'react'

// 비대면 진료 영상통화 화면 (환자/병원 공용)
// - 영상·음성은 두 사람의 기기끼리 직접 연결돼요 (WebRTC). 서버는 연결 신호만 전달해줘요.
// - 병원이 "통화를 거는 쪽"(offer), 환자가 "받는 쪽"(answer)이에요.
// client: { room(room), join(room), signal(room, type, payload), signals(room, since), end(room) }
export default function VideoCall({ room, role, client, onClose }) {
  const localRef = useRef(null)
  const remoteRef = useRef(null)
  const controlRef = useRef({ leave: null, end: null, toggleMic: null, toggleCam: null })

  const [phase, setPhase] = useState('starting') // starting | waiting | connecting | connected | ended | error
  const [info, setInfo] = useState(null)
  const [error, setError] = useState('')
  const [audioOnly, setAudioOnly] = useState(false)
  const [micOn, setMicOn] = useState(true)
  const [camOn, setCamOn] = useState(true)
  const [seconds, setSeconds] = useState(0)

  useEffect(() => {
    let cancelled = false
    let timer = null
    let stream = null
    let pc = null
    let sid = null
    let lastId = 0
    let remoteReady = false
    let pending = []
    let polling = false

    function setPhaseSafe(next) {
      if (!cancelled) setPhase(next)
    }

    function closePeer() {
      if (pc) {
        pc.ontrack = null
        pc.onicecandidate = null
        pc.onconnectionstatechange = null
        pc.close()
        pc = null
      }
      if (remoteRef.current) remoteRef.current.srcObject = null
      remoteReady = false
      pending = []
    }

    function makePeer(newSid, iceServers) {
      closePeer()
      sid = newSid
      pc = new RTCPeerConnection({ iceServers })
      stream.getTracks().forEach((t) => pc.addTrack(t, stream))
      pc.ontrack = (e) => {
        if (remoteRef.current) remoteRef.current.srcObject = e.streams[0]
      }
      pc.onicecandidate = (e) => {
        if (e.candidate) client.signal(room, 'candidate', { sid: newSid, candidate: e.candidate.toJSON() }).catch(() => {})
      }
      pc.onconnectionstatechange = () => {
        if (!pc) return
        const st = pc.connectionState
        if (st === 'connected') setPhaseSafe('connected')
        else if (st === 'connecting') setPhaseSafe('connecting')
        else if (st === 'disconnected') setPhaseSafe('connecting') // 잠깐 끊긴 것일 수 있어서 다시 연결을 기다려요
        else if (st === 'failed') {
          setError('상대방과 직접 연결하지 못했어요. 와이파이로 바꾸거나 잠시 후 다시 들어와 주세요.')
          setPhaseSafe('error')
        }
      }
    }

    async function flushPending() {
      const list = pending
      pending = []
      for (const c of list) {
        try { await pc.addIceCandidate(c) } catch { /* 오래된 후보는 무시 */ }
      }
    }

    async function handleSignal(sig, iceServers) {
      const p = sig.payload || {}
      if (role === 'hospital') {
        if (sig.type === 'ready') {
          // 환자가 들어왔어요 → 새 연결을 만들어 통화를 걸어요
          makePeer(Math.random().toString(36).slice(2), iceServers)
          setPhaseSafe('connecting')
          const offer = await pc.createOffer()
          await pc.setLocalDescription(offer)
          await client.signal(room, 'offer', { sid, sdp: { type: offer.type, sdp: offer.sdp } })
        } else if (sig.type === 'answer' && pc && p.sid === sid) {
          await pc.setRemoteDescription(p.sdp)
          remoteReady = true
          await flushPending()
        } else if (sig.type === 'bye') {
          closePeer()
          setPhaseSafe('waiting')
        }
      } else {
        if (sig.type === 'offer') {
          makePeer(p.sid, iceServers)
          setPhaseSafe('connecting')
          await pc.setRemoteDescription(p.sdp)
          remoteReady = true
          await flushPending()
          const answer = await pc.createAnswer()
          await pc.setLocalDescription(answer)
          await client.signal(room, 'answer', { sid, sdp: { type: answer.type, sdp: answer.sdp } })
        } else if (sig.type === 'bye') {
          closePeer()
          setPhaseSafe('ended')
        }
      }
      if (sig.type === 'candidate' && pc && p.sid === sid) {
        if (remoteReady) {
          try { await pc.addIceCandidate(p.candidate) } catch { /* 무시 */ }
        } else {
          pending.push(p.candidate)
        }
      }
    }

    async function start() {
      try {
        const meta = await client.room(room)
        if (cancelled) return
        setInfo(meta.booking)
        if (meta.booking.endedAt && role === 'patient') {
          setPhaseSafe('ended')
          return
        }

        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error('이 브라우저에서는 영상 진료를 지원하지 않아요. 크롬이나 사파리 최신 버전으로 열어주세요.')
        }
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: true })
        } catch {
          try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: true })
            setAudioOnly(true)
            setCamOn(false)
          } catch {
            throw new Error('카메라와 마이크 사용을 허용해주세요. 주소창 옆 자물쇠 아이콘에서 권한을 바꿀 수 있어요.')
          }
        }
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        if (localRef.current) localRef.current.srcObject = stream

        await client.join(room)
        if (cancelled) return
        setPhaseSafe('waiting')
        if (role === 'patient') await client.signal(room, 'ready', { at: Date.now() })

        timer = setInterval(async () => {
          if (polling || cancelled) return
          polling = true
          try {
            const data = await client.signals(room, lastId)
            for (const sig of data.signals) {
              lastId = Math.max(lastId, sig.id)
              if (cancelled) break
              try { await handleSignal(sig, meta.iceServers) } catch (e) { console.error('[video]', e) }
            }
          } catch {
            // 일시적인 네트워크 오류는 다음 주기에 다시 시도
          } finally {
            polling = false
          }
        }, 1000)
      } catch (err) {
        if (!cancelled) {
          setError(err.message || '영상 진료를 시작하지 못했어요')
          setPhase('error')
        }
      }
    }

    controlRef.current.toggleMic = () => {
      if (!stream) return
      const next = !stream.getAudioTracks().every((t) => t.enabled)
      stream.getAudioTracks().forEach((t) => { t.enabled = next })
      setMicOn(next)
    }
    controlRef.current.toggleCam = () => {
      if (!stream || stream.getVideoTracks().length === 0) return
      const next = !stream.getVideoTracks().every((t) => t.enabled)
      stream.getVideoTracks().forEach((t) => { t.enabled = next })
      setCamOn(next)
    }
    controlRef.current.leave = async () => {
      if (role === 'patient') await client.signal(room, 'bye', null).catch(() => {})
      onClose(false)
    }
    controlRef.current.end = async () => {
      await client.end(room).catch(() => {})
      onClose(true)
    }

    start()

    return () => {
      cancelled = true
      clearInterval(timer)
      closePeer()
      if (stream) stream.getTracks().forEach((t) => t.stop())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, role])

  // 통화 시간 표시
  useEffect(() => {
    if (phase !== 'connected') return
    const t = setInterval(() => setSeconds((s) => s + 1), 1000)
    return () => clearInterval(t)
  }, [phase])

  const mm = String(Math.floor(seconds / 60)).padStart(2, '0')
  const ss = String(seconds % 60).padStart(2, '0')
  const otherName = role === 'patient' ? info?.hospitalName : info?.patientName

  return (
    <div className="tm-call">
      <video ref={remoteRef} className="tm-remote" autoPlay playsInline />
      <video ref={localRef} className={`tm-local ${camOn ? '' : 'off'}`} autoPlay playsInline muted />

      <div className="tm-top">
        <span className="tm-top-name">{otherName || '비대면 진료'}</span>
        {phase === 'connected' && <span className="tm-top-time">{mm}:{ss}</span>}
      </div>

      {phase !== 'connected' && (
        <div className="tm-center">
          {phase === 'starting' && <p>준비하는 중이에요...</p>}
          {phase === 'waiting' && (
            <>
              <p className="tm-center-big">
                {role === 'patient' ? '병원이 들어오길 기다리고 있어요' : '환자가 들어오길 기다리고 있어요'}
              </p>
              <p>{role === 'patient' ? '이 화면을 켜 둔 채로 잠시만 기다려주세요' : '환자가 입장하면 자동으로 연결돼요'}</p>
            </>
          )}
          {phase === 'connecting' && <p className="tm-center-big">연결하는 중이에요...</p>}
          {phase === 'ended' && (
            <>
              <p className="tm-center-big">진료가 끝났어요</p>
              <p>처방전이 발급되면 알림으로 알려드려요</p>
            </>
          )}
          {phase === 'error' && <p className="tm-center-big tm-error">{error}</p>}
          {audioOnly && phase !== 'error' && phase !== 'ended' && <p className="tm-hint">카메라를 쓸 수 없어 음성으로만 진료해요</p>}
        </div>
      )}

      <div className="tm-controls">
        {phase !== 'ended' && phase !== 'error' && (
          <>
            <button type="button" className={`tm-btn ${micOn ? '' : 'off'}`} onClick={() => controlRef.current.toggleMic?.()}>
              {micOn ? '🎤 마이크 켜짐' : '🔇 마이크 꺼짐'}
            </button>
            {!audioOnly && (
              <button type="button" className={`tm-btn ${camOn ? '' : 'off'}`} onClick={() => controlRef.current.toggleCam?.()}>
                {camOn ? '📹 카메라 켜짐' : '🚫 카메라 꺼짐'}
              </button>
            )}
          </>
        )}
        {role === 'hospital' && phase !== 'ended' && phase !== 'error' && (
          <button type="button" className="tm-btn danger" onClick={() => controlRef.current.end?.()}>진료 종료</button>
        )}
        <button
          type="button"
          className={`tm-btn ${role === 'patient' && phase !== 'ended' && phase !== 'error' ? 'danger' : ''}`}
          onClick={() => (phase === 'ended' || phase === 'error' ? onClose(false) : controlRef.current.leave?.())}
        >
          {phase === 'ended' || phase === 'error' ? '닫기' : role === 'patient' ? '나가기' : '잠시 닫기'}
        </button>
      </div>
    </div>
  )
}
