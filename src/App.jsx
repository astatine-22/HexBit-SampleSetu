import React, { useState } from 'react';
import { StoreProvider, useStore } from './lib/store.jsx';
import Landing from './components/Landing.jsx';
import Dashboard from './components/Dashboard.jsx';
import AuthScreen from './components/AuthScreen.jsx';

function EntryGate({ goHome }) {
  const { auth } = useStore();
  return auth ? <Dashboard goHome={goHome}/> : <AuthScreen goHome={goHome}/>;
}

export default function App() {
  const [view, setView] = useState('landing');
  return (
    <StoreProvider>
      {view === 'landing'
        ? <Landing goDemo={() => { setView('demo'); window.scrollTo(0,0); }}/>
        : <EntryGate goHome={() => { setView('landing'); window.scrollTo(0,0); }}/>}
    </StoreProvider>
  );
}
