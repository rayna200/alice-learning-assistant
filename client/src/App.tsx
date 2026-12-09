import AliceViewer from './avatar/AliceViewer';
import AgentSidebar from './agent/AgentSidebar';

export default function App() {
  return (
    <div className="app-shell">
      <div className="avatar-pane">
        <AliceViewer />
      </div>
      <AgentSidebar />
    </div>
  );
}
