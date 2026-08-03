import "./styles.css";

const app = document.querySelector<HTMLElement>("#app");

if (!app) {
  throw new Error("Launcher root element is missing");
}

app.innerHTML = `
  <section class="shell">
    <p class="eyebrow">Kingdoms of Veloria</p>
    <h1>Launcher security foundation</h1>
    <p>Manifest signature tests are active. File verification is not enabled yet.</p>
    <button type="button" disabled>Play unavailable in development build</button>
  </section>
`;

