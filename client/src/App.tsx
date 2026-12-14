import AliceViewer from './avatar/AliceViewer';
import AgentSidebar from './agent/AgentSidebar';
import LibraryPage from './library/LibraryPage';

export default function App() {
  if (window.location.pathname === '/library') {
    return <LibraryPage />;
  }

  return (
    <div className="app-shell">
      <div className="avatar-pane">
        <AliceViewer />
      </div>
      <AgentSidebar />
    </div>
  );
}
