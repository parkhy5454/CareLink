import VideoCall from '../components/VideoCall.jsx'
import { api } from '../api.js'

// 환자용 비대면(영상) 진료 화면
const client = {
  room: api.videoRoom,
  join: api.videoJoin,
  signal: api.videoSignal,
  signals: api.videoSignals,
  end: async () => {} // 진료 종료는 병원만 할 수 있어요
}

export default function VideoVisit({ booking, onClose }) {
  return <VideoCall room={booking.video_room} role="patient" client={client} onClose={onClose} />
}
