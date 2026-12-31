import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { get } from './api';
import { ToastProvider, useAsync, Loading } from './ui';
import Setup from './pages/Setup';
import Login from './pages/Login';
import Authorize from './pages/Authorize';
import PublicProfile from './pages/PublicProfile';
import Connect from './pages/Connect';
import AdminLayout from './pages/admin/Layout';
import Home from './pages/admin/Home';
import MyData from './pages/admin/MyData';
import LifeHub from './pages/admin/LifeHub';
import Category from './pages/admin/Category';
import Lifestream from './pages/admin/Lifestream';
import Calendar from './pages/admin/Calendar';
import Contacts from './pages/admin/Contacts';
import ImportPeople from './pages/admin/ImportPeople';
import Activity from './pages/admin/Activity';
import TasksPage from './pages/admin/TasksPage';
import ContactDetail from './pages/admin/ContactDetail';
import Messages from './pages/admin/Messages';
import Review from './pages/admin/Review';
import Assistants from './pages/admin/Assistants';
import Receipts from './pages/admin/Receipts';
import Documents from './pages/admin/Documents';
import SharedDocument from './pages/SharedDocument';
import SharedCopy from './pages/SharedCopy';
import AgentOk from './pages/AgentOk';
import PublicEditor from './pages/admin/PublicEditor';
import Settings from './pages/admin/Settings';
import { DataModel, Endpoints } from './pages/admin/Reference';

/** "/" is the setup page until someone claims this Little Dipper, then the public profile. */
function Root() {
  const { data } = useAsync(() => get<{ claimed: boolean }>('/api/node/status'), []);
  if (!data) return <div style={{ padding: 48 }}><Loading /></div>;
  return data.claimed ? <PublicProfile /> : <Setup />;
}

export default function App() {
  return (
    <ToastProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Root />} />
          <Route path="/claim" element={<Setup />} />
          <Route path="/login" element={<Login />} />
          <Route path="/oauth/authorize" element={<Authorize />} />
          <Route path="/connect" element={<Connect />} />
          <Route path="/s/:token" element={<SharedDocument />} />
          <Route path="/c/:token" element={<SharedCopy />} />
          <Route path="/ok/:id" element={<AgentOk />} />
          <Route path="/admin" element={<AdminLayout />}>
            <Route index element={<Home />} />
            <Route path="data" element={<Navigate to="/admin/life/profile" replace />} />
            <Route path="life" element={<LifeHub />} />
            <Route path="life/profile" element={<MyData />} />
            <Route path="life/timeline" element={<Navigate to="/admin/lifestream" replace />} />
            <Route path="lifestream" element={<Lifestream />} />
            <Route path="calendar" element={<Calendar />} />
            <Route path="life/receipts" element={<Navigate to="/admin/receipts" replace />} />
            <Route path="life/:domain" element={<Category />} />
            <Route path="receipts" element={<Receipts />} />
            <Route path="documents" element={<Documents />} />
            <Route path="documents/:id" element={<Documents />} />
            <Route path="relationships" element={<Contacts />} />
            <Route path="relationships/import" element={<ImportPeople />} />
            <Route path="relationships/:id" element={<ContactDetail />} />
            <Route path="contacts" element={<Navigate to="/admin/relationships" replace />} />
            <Route path="contacts/:id" element={<ContactRedirect />} />
            <Route path="messages" element={<Messages />} />
            <Route path="activity" element={<Activity />} />
            <Route path="tasks" element={<TasksPage />} />
            <Route path="review" element={<Review />} />
            <Route path="assistants" element={<Assistants />} />
            <Route path="messages/:contactId" element={<Messages />} />
            <Route path="public" element={<PublicEditor />} />
            <Route path="apps" element={<AppsRedirect />} />
            <Route path="settings" element={<Settings />} />
            <Route path="settings/:tab" element={<Settings />} />
            <Route path="reference/model" element={<DataModel />} />
            <Route path="reference/endpoints" element={<Endpoints />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </ToastProvider>
  );
}

/** Contacts became Relationships: old links still land on the person. */
/** Apps and access moved into Settings; old links (notifications, bookmarks) keep working. */
function AppsRedirect() {
  const loc = useLocation();
  return <Navigate to={`/admin/settings/apps${loc.search}`} replace />;
}

function ContactRedirect() {
  const { id } = useParams();
  return <Navigate to={`/admin/relationships/${id}`} replace />;
}
