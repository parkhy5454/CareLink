const TABS = [
  { key: 'home', icon: '⌂', label: '홈' },
  { key: 'bookings', icon: '📅', label: '내 예약' },
  { key: 'telemedicine', icon: '📹', label: '비대면 진료' },
  { key: 'status', icon: '💊', label: '약국·처방전' },
  { key: 'myinfo', icon: '▤', label: '내 정보' }
]

export default function TabBar({ active, onChange }) {
  return (
    <div className="tabbar">
      {TABS.map((t) => (
        <button
          key={t.key}
          type="button"
          className={`tabbar-btn ${active === t.key ? 'active' : ''}`}
          onClick={() => onChange(t.key)}
        >
          <span className="tabbar-icon">{t.icon}</span>
          {t.label}
        </button>
      ))}
    </div>
  )
}
