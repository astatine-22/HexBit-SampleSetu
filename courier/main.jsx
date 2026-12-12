import React from 'react';
import { createRoot } from 'react-dom/client';
import { StoreProvider } from '../src/lib/store.jsx';
import { LanguageProvider } from '../src/lib/i18n.jsx';
import CourierApp from '../src/courier/CourierApp.jsx';
import '../src/index.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <LanguageProvider>
      <StoreProvider>
        <CourierApp />
      </StoreProvider>
    </LanguageProvider>
  </React.StrictMode>,
);
