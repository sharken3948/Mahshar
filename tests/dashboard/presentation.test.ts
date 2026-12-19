import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

function cssFiles(path:string):string[]{
 return readdirSync(path,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?cssFiles(join(path,entry.name)):entry.name.endsWith('.css')?[join(path,entry.name)]:[])
}

test('shared logo keeps its responsive scale while allowing the full artwork to render',()=>{
 const css=readFileSync('src/components/mahshar-logo.module.css','utf8')
 assert.match(css,/overflow:\s*visible/)
 assert.doesNotMatch(css,/overflow:\s*hidden/)
 for(const width of ['116px','142px','160px','184px'])assert.ok(css.includes(`width: ${width}`),width)
 assert.match(css,/height:\s*auto/)
})

test('landing navigation gets its own larger centered logo treatment',()=>{
 const logo=readFileSync('src/components/mahshar-logo.module.css','utf8')
 const navbar=readFileSync('src/components/NavBar.tsx','utf8')
 const navbarCss=readFileSync('src/components/nav-bar.module.css','utf8')
 const landing=readFileSync('src/app/page.tsx','utf8')
 for(const width of ['142px','170px','190px','215px'])assert.ok(logo.includes(`width: ${width}`),width)
 assert.match(logo,/\.landing \.image[^}]*position:\s*absolute[^}]*transform:\s*none/)
 assert.match(navbar,/landing \? styles\.landingNav : styles\.dashboardNav/)
 assert.match(navbarCss,/\.landingNavInner,\s*\.appNavInner\s*\{[^}]*max-width:\s*1560px/)
 assert.match(landing,/<NavBar landing \/>/)
 assert.match(landing,/>MAHSHAR API MARKETPLACE<\/p>/)
 assert.doesNotMatch(landing,/h-px w-9 bg-\[#2775ca\]/)
})

test('app CSS uses readable semantic sizes instead of sub-13px text',()=>{
 const global=readFileSync('src/app/globals.css','utf8')
 assert.match(global,/--mahshar-caption-size:\s*13px/)
 assert.match(global,/--mahshar-support-size:\s*14px/)
 // These existing selector-specific rules are deliberately compact metadata,
 // small-caps, diagram labels, or status chips. Keep the allowlist narrow so
 // any new unlisted sub-13px declaration still fails this gate.
 const selectorRule=(selector:string)=>new RegExp(`${selector.replace(/[.*+?^${}()|[\\]\\]/g,'\\\\$&')}\\s*\\{[^{}]*font-size:\\s*(?:[0-9]|1[0-2])px\\b[^{}]*\\}`,'g')
 const subThirteenExceptions:Record<string,RegExp[]>={
   'src/components/onboarding-form.module.css':[selectorRule('.suggestionList span')],
   'src/components/public-trust-panel.module.css':[
     selectorRule('.intro p'),selectorRule('.signal small'),selectorRule('.signal > span'),selectorRule('.disclaimer'),
   ],
   'src/app/marketplace/marketplace.module.css':[selectorRule('.eyebrow'),selectorRule('.cardMeta'),selectorRule('.cardFooter div span')],
   'src/app/landing.module.css':[selectorRule('.ecosystemHeader > span')],
   'src/app/apis/[id]/[slug]/api-detail.module.css':[selectorRule('.badges'),selectorRule('.factGrid dt'),selectorRule('.purchaseCard > p')],
   'src/app/admin/maintenance/maintenance.module.css':[
     selectorRule('.heading span, .panel header span, .details header span'),selectorRule('.summaryCard span'),
     selectorRule('.tableViewport th'),selectorRule('.tableViewport td button'),selectorRule('.detailGrid dt'),
   ],
   'src/app/admin/worker/worker.module.css':[
     selectorRule('.metricGrid small'),selectorRule('.currentActivity > span'),selectorRule('.currentActivity small'),
     selectorRule('.pagination'),selectorRule('.activityList time'),selectorRule('.technical > summary span'),
     selectorRule('.invitationDialog header span'),selectorRule('.invitationMeta'),selectorRule('.invitation dl'),
     selectorRule('.invitation ul'),selectorRule('.tableViewport td::before'),
   ],
   'src/app/admin/free-api-worker/worker.module.css':[selectorRule('.scroll details')],
   'src/app/admin/outreach/outreach.module.css':[
     selectorRule('.tabs .unmatchedCount'),selectorRule('.matchedChip, .unmatchedChip, .classificationChip, .statusChip, .incomingLabel'),
     selectorRule('.deliveryMetadata dt'),selectorRule('.deliveryStatus span, .deliveryStatus time'),selectorRule('.deliveryStatus li'),
     selectorRule('.replyIndicator'),selectorRule('.conversation header span, .conversation header small'),selectorRule('.messageId'),
     selectorRule('.inboxDetails header > span'),selectorRule('.inboxDetails dt'),selectorRule('.readOnlyNotice span'),
   ],
   'src/app/education-pages.module.css':[
     selectorRule('.eyebrow, .eyebrowLight'),selectorRule('.diagramHeader'),selectorRule('.diagramHeader i'),
     selectorRule('.diagramNode small, .mahsharNode small, .diagramConsumers small, .endpointNode small, .consumerRow small'),
     selectorRule('.diagramNode > span, .endpointNode > span'),selectorRule('.mahsharNode div span, .providerMahshar div span'),
     selectorRule('.diagramConnector'),selectorRule('.ecosystemDiagram > p'),selectorRule('.journeyCard > div span'),
     selectorRule('.journeyCard li span'),selectorRule('.journeyBridge small'),selectorRule('.workflowCard > span'),
     selectorRule('.paymentSequence div > span'),selectorRule('.cardLabel'),selectorRule('.verticalConnector'),
     selectorRule('.flowLane header span'),selectorRule('.flowLane li'),selectorRule('.flowLane li span'),
     selectorRule('.requirementStack span'),selectorRule('.handledGrid article > span'),selectorRule('.layerStack small'),
     selectorRule('.layerStack span'),selectorRule('.onboardingFlow li > span'),selectorRule('.flowAction > span'),
   ],
 }
 for(const file of [...cssFiles('src/app'),...cssFiles('src/components')]){
   let css=readFileSync(file,'utf8')
   for(const exception of subThirteenExceptions[file]??[]) css=css.replace(exception,'')
   assert.doesNotMatch(css,/font-size:\s*(?:[0-9]|1[0-2])px\b/,file)
 }
})

test('shared bridge amount control has subtle focus and a stronger MAX action',()=>{
 const css=readFileSync('src/app/dashboard/wallet/bridge/bridge.module.css','utf8')
 assert.match(css,/\.amount:focus-within[^}]*box-shadow:\s*inset/)
 assert.match(css,/\.amount input:focus[^}]*outline:\s*none/)
 assert.doesNotMatch(css,/\.amount:focus-within[^}]*0 0 0 3px/)
 assert.match(css,/\.amount button[^}]*color:\s*#135fae[^}]*font-weight:\s*800/i)
 assert.match(css,/\.amount button:hover:not\(:disabled\)/)
 assert.match(css,/\.amount button:focus-visible/)
})

test('shared dashboard card headings render once and Settings content opts out of value typography',()=>{
 const css=readFileSync('src/app/dashboard/dashboard.module.css','utf8')
 const settings=readFileSync('src/app/dashboard/settings/page.tsx','utf8')
 const headerRule=css.match(/\.headerCopy h2\s*\{[^}]*\}/)?.[0] ?? ''
 assert.ok(headerRule)
 assert.doesNotMatch(headerRule,/text-shadow/)
 assert.match(css,/\.card\s*>\s*div\.settingsCardBody:nth-child\(2\)[^}]*letter-spacing:\s*normal[^}]*line-height:\s*normal/)
 assert.equal(settings.match(/styles\.settingsCardBody/g)?.length,2)
 assert.match(css,/\.balanceValue\s*\{/)
 assert.match(css,/\.card :global\(\.font-mono\.text-2xl\)/)
})

test('dashboard navigation names the dedicated Solana funding flow directionally',()=>{
 const visuals=readFileSync('src/app/dashboard/dashboard-visuals.tsx','utf8')
 const overview=readFileSync('src/app/dashboard/page.tsx','utf8')
 const css=readFileSync('src/app/dashboard/dashboard.module.css','utf8')
 const labels=[...visuals.matchAll(/label: '([^']+)', href: '\/dashboard(?:[^']*)'/g)].map(match=>match[1])
 assert.deepEqual(labels,['Dashboard','Wallet','Bridge','Earnings','Transactions','Solana to Arc','APIs','Settings'])
 assert.match(visuals,/label: 'Transactions', href: '\/dashboard\/transactions'/)
 assert.match(visuals,/label: 'Solana to Arc', href: '\/dashboard\/solana'/)
 assert.doesNotMatch(visuals,/label: 'Solana', href: '\/dashboard\/solana'/)
 assert.match(visuals,/<span className=\{styles\.navText\}>\{label\}<\/span>/)
 assert.match(css,/\.sectionNav a, \.sectionNav button \{[^}]*flex-wrap:\s*nowrap[^}]*white-space:\s*nowrap/)
 assert.match(css,/\.navText \{[^}]*flex:\s*0 0 auto[^}]*white-space:\s*nowrap/)
 assert.match(css,/\.activeDot \{[^}]*position:\s*absolute[^}]*top:\s*50%[^}]*right:\s*14px/)
 assert.match(css,/@media \(max-width: 900px\) \{\s*\.shell \{ --sidebar-width: 208px;/)
 assert.equal(overview.match(/Open Solana to Arc/g)?.length,2)
 assert.doesNotMatch(overview,/Open Solana → Arc/)
})
