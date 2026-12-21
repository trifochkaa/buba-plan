/*
 * Настройки облака «Мой планер» (Firebase).
 * Вставьте сюда firebaseConfig из консоли Firebase:
 *   Project settings → General → Your apps → Web app → SDK setup and configuration → Config.
 * Эти значения не секретны: доступ к данным защищают правила Firestore (firestore.rules).
 * Пока apiKey пустой, планер работает как раньше — только в памяти браузера, без входа.
 */
window.BUBA_FIREBASE = {
  apiKey: "",
  authDomain: "",
  projectId: "",
  storageBucket: "",
  messagingSenderId: "",
  appId: ""
};
