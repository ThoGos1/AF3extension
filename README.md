# AlphaFold Server Helper

A userscript that adds a few missing features to [alphafoldserver.com](https://alphafoldserver.com/):

- **Starts saved jobs for you**, one after another, including jobs you just imported from a JSON file.
- **Shows scores in the job list**, so you don't have to open every job.
- **Shows what each job contains**: DNA, RNA, ligands, ions and modifications.
- **Lists AlphaFold's metrics** at the bottom of each results page.

It works in Safari (Userscripts app) and Google Chrome (Violentmonkey). This is an unofficial helper, not made by Google.

## Which file do I need?

| Browser | Install this first | Use this file |
|---|---|---|
| Safari | [Userscripts](https://apps.apple.com/app/userscripts/id1463298887) (App Store) | `alphafold-server-helper.user.js` |
| Google Chrome | [Violentmonkey](https://violentmonkey.github.io/) | `alphafold-server-helper.violentmonkey.user.js` |

Both files do the same thing; only the script name differs.

## Install

### Safari (Userscripts)

1. Install **Userscripts** from the App Store and open it once.
2. In the app, note the scripts folder, or choose your own.
3. Copy `alphafold-server-helper.user.js` into that folder.
4. In Safari, go to **Settings → Extensions** and turn on **Userscripts**.
5. Open alphafoldserver.com, click the Userscripts icon in the toolbar and allow it on this website.
6. Reload the page.

### Google Chrome (Violentmonkey)

1. Install **Violentmonkey** from its website or the Chrome Web Store.
2. Go to `chrome://extensions`, open **Details** for Violentmonkey and turn on **Allow User Scripts**, if you see that option.
3. Click the Violentmonkey icon, open its dashboard, and press **+ → New**.
4. Delete the sample text, paste in everything from `alphafold-server-helper.violentmonkey.user.js`, and save.
5. Reload alphafoldserver.com.

It worked if you see a **Start saved jobs** button above your job list.

### Update

- **Safari:** replace the file in the scripts folder with the new one.
- **Chrome:** open the script in the Violentmonkey dashboard, replace all of the text, and save.

Then reload AlphaFold. The version number is on line 4 of the file. Keep only one copy of the script in each browser.

## How to use it

### Start jobs automatically

> **Every job that is started uses up your daily AlphaFold quota.**

- **After importing a JSON file:** the imported jobs start by themselves. To turn this off, untick **Auto-start imported jobs** above the job list.
- **Jobs you saved earlier:** press **Start saved jobs**. This starts *all* saved drafts.

If you have a job open in the editor, a pop-up warns you that it will be replaced. Press **Run** to continue, or **Cancel** if you want to save it first.

While it runs, leave the tab open and don't use the page. The script switches the list to the highest "items per page" setting (currently 100) and leaves it there, submits each draft, then returns to the first page of the list. Press **Stop** to end early.

It stops when your quota is used up or after three failures in a row. Jobs it couldn't start stay saved, and the reason appears next to the button. Imported jobs that share a name with another draft are skipped, because the script can't tell them apart.

### Job list: contents

An extra column shows everything besides the protein chains, for example `DNA ×2`, `ATP` or `Mg²⁺`. Modifications are grouped into symbols; hover over one for the exact name.

| Symbol | Meaning | Symbol | Meaning |
|---|---|---|---|
| **P** (yellow circle) | Phosphorylation | **Cr** | Crotonylation |
| **G** (red triangle) | Glycan | **Mal** | Malonylation |
| **S** | Sulfation | **Fo** | Formylation |
| **Me** | Methylation | **Cx** | Carboxylation |
| **Ac** | Acetylation | **Cb** | Carbamylation |
| **OH** | Hydroxylation | **Cit** | Citrullination |
| **O** | Oxidation | **Su** | Succinimide |
| **NO** | Nitrosylation | **Ψ** | Pseudouridine |
| **NH₂** | Amidation | **Ab** | Abasic site |
| **Lip** | Lipidation | | |

### Job list: scores

For finished jobs, another column shows the scores of the top-ranked model:

| Score | What it tells you | Colours |
|---|---|---|
| **pLDDT** (0–100) | Local confidence, averaged over all atoms | Dark blue ≥ 90, light blue ≥ 70, yellow ≥ 50, orange below |
| **pTM** (0–1) | Confidence in the overall structure | Green ≥ 0.5, red below |
| **ipTM** (0–1) | Confidence in how the chains fit together | Green ≥ 0.8, yellow ≥ 0.6, red below |

`–` means there is no value, such as ipTM for a single chain. If scores fail to load, press **Retry**.

### Results page: AlphaFold metrics

Open a job and scroll to the very bottom. Hover over a card or column heading for an explanation.

- **Whole structure:** ranking score, pTM, ipTM, fraction disordered, clash (yes/no) and recycles
- **Per chain:** pTM and ipTM
- **Per pair of chains:** ipTM and lowest PAE in each direction
- **All five models:** main scores side by side

These numbers are copied directly from AlphaFold's output. The only number the script calculates is the average pLDDT in the job list, because AlphaFold only gives pLDDT per atom. BSA, RMSD, Ramachandran and rotamer outliers are not shown because AlphaFold doesn't provide them.

## Something isn't working

| Problem | Try this |
|---|---|
| Nothing appears | Reload the page. Check that the extension and script are on and allowed on alphafoldserver.com. In Chrome, also check **Allow User Scripts**. |
| Scores are missing | Make sure you are signed in, then press **Retry**. |
| "The items per page could not be changed" | Jobs still start, just more slowly. Check that you have the newest version. |
| Jobs don't start | Check your remaining quota and the message next to the button. |
| It stopped working after AlphaFold changed its website | The script relies on the site's current layout and may need an update. |

## Privacy

The script uses your existing AlphaFold login and only contacts alphafoldserver.com and `www.gstatic.com`, where Google keeps the example results. It sends nothing to anyone else. Scores and your auto-start setting are saved in your browser.
