// The console's only script. Pages work without it; it adds copy buttons and shows times in the viewer's zone.
for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-copy]")) {
    const source = document.getElementById(button.dataset.copy ?? "");
    if (!source || !navigator.clipboard) {
        continue;
    }
    const label = button.textContent;
    button.hidden = false;
    button.addEventListener("click", () => {
        navigator.clipboard.writeText(source.textContent ?? "").then(
            () => { button.textContent = "Copied"; },
            () => { button.textContent = "Not copied. Select the text instead."; }
        );
        setTimeout(() => { button.textContent = label; }, 2500);
    });
}

const stamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
for (const time of document.querySelectorAll<HTMLTimeElement>("time[datetime]")) {
    const date = new Date(time.dateTime);
    if (Number.isNaN(date.getTime())) {
        continue;
    }
    if (time.dataset.show === "stamp") {
        time.textContent = stamp.format(date);
    }
    else {
        time.title = stamp.format(date);
    }
}

export {};
