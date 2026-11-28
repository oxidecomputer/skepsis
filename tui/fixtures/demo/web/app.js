// Fetch the diff and draw it, one section per file.
const res = await fetch("/diff");
if (!res.ok) throw new Error(`GET /diff: ${res.status}`);
const files = await res.json();
const main = document.getElementById("diff");
for (const f of files) {
  const section = document.createElement("section");
  const h = document.createElement("h2");
  h.textContent = f.label ?? f.path;
  section.append(h);
  main.append(section);
}
