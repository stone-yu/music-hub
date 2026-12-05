'use strict'
// Browser presentation preferences, independent of the server download settings.
const homeShelves = (() => {
  const titles = {favorites:'收藏里的偏爱',kids:'童声里的快乐',folk:'民谣岁月轻吟',relaxed:'享受惬意时光',rediscover:'好久不见的歌',popular:'百听不厌的歌',library:'曲库里的好歌'}
  const keys = Object.keys(titles), storageKey = 'music-hub:home-shelves:v1'
  function read() {
    let v = {}; try { v = JSON.parse(localStorage.getItem(storageKey)) || {} } catch {}
    return {enabled:v.enabled !== false, order:[...new Set([...(Array.isArray(v.order)?v.order:[]),...keys])].filter(k=>keys.includes(k)), hidden:keys.filter(k=>Array.isArray(v.hidden)&&v.hidden.includes(k)), large:keys.filter(k=>Array.isArray(v.large)?v.large.includes(k):['kids','library'].includes(k))}
  }
  function editor(box) {
    const v = read()
    const draw = () => {
      box.innerHTML = `<h3>首页推荐</h3><label class="shelf-master">显示推荐栏目 <input type="checkbox" data-master ${v.enabled?'checked':''}></label><p class="hint">调整精选页的推荐栏目。在此浏览器自动保存。</p>`
      v.order.forEach((k,i) => {
        const row = document.createElement('div'); row.className='shelf-pref'; row.innerHTML=`<label><input type="checkbox" ${v.hidden.includes(k)?'':'checked'}> ${titles[k]}</label><span class="shelf-size"><button type="button" aria-pressed="${!v.large.includes(k)}">小图</button><button type="button" aria-pressed="${v.large.includes(k)}">大图</button></span><button type="button" aria-label="上移${titles[k]}" ${i===0?'disabled':''}>↑</button><button type="button" aria-label="下移${titles[k]}" ${i===v.order.length-1?'disabled':''}>↓</button>`
        row.querySelector('input').onchange = e => { v.hidden=v.hidden.filter(x=>x!==k); if(!e.target.checked)v.hidden.push(k); save() }
        const buttons=row.querySelectorAll('button'); [0,1].forEach(j=>buttons[j].onclick=()=>{v.large=v.large.filter(x=>x!==k);if(j)v.large.push(k);save()}); [-1,1].forEach((step,j)=>buttons[j+2].onclick=()=>{[v.order[i],v.order[i+step]]=[v.order[i+step],v.order[i]];save()});box.append(row)
      }); box.querySelector('[data-master]').onchange=e=>{v.enabled=e.target.checked;save()}
    }
    const save=()=>{try{localStorage.setItem(storageKey,JSON.stringify(v));draw()}catch{toast('浏览器未允许保存推荐设置')}};draw()
  }
  return {titles,read,editor}
})()
