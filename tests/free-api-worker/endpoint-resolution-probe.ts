import { documentation } from '../../src/lib/free-api-worker/discovery'
import { Network } from '../../src/lib/free-api-worker/network'
import { evaluate } from '../../src/lib/free-api-worker/pipeline'
import type { Lead } from '../../src/lib/free-api-worker/model'

const candidates: Lead[] = [
  { id:'probe-xivapi',providerId:'xivapi.com',name:'XIVAPI',description:'Final Fantasy XIV data API',docs:'https://xivapi.com/docs',sources:[],auth:'none' },
  { id:'probe-stapi',providerId:'stapi.co',name:'STAPI',description:'Star Trek API',docs:'https://stapi.co/api-documentation',sources:[],auth:'none' },
  { id:'probe-countryapi',providerId:'github:fabian7593/countryapi',name:'CountryAPI',description:'Country data API',docs:'https://fabian7593.github.io/CountryAPI/',sources:[],auth:'none' },
  { id:'probe-funtranslations',providerId:'funtranslations.com',name:'Fun Translations API',description:'Free translation API',docs:'https://funtranslations.com/api/',sources:[],auth:'none' },
  { id:'probe-goqr',providerId:'goqr.me',name:'goQR',description:'QR code API',docs:'https://goqr.me/api/doc/',sources:[],auth:'none' },
]
const network = new Network()
async function main() {
  for (const item of candidates) {
    const result = await documentation(item, network)
    const evaluated = await evaluate(item, network)
    console.log(JSON.stringify({name:item.name,pages:result.pages.map(page=>({url:page.url,status:page.status,type:page.type,bytes:page.body.length})),endpoints:result.endpoints,endpointDocs:result.endpointDocs,evaluated:{reason:evaluated.reason,technical:evaluated.technical,freeAccess:evaluated.freeAccess,endpoint:evaluated.endpoint,permission:evaluated.permission,termsChecked:evaluated.termsChecked}}))
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
