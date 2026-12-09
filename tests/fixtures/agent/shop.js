const PRODUCTS=[
 {id:1,name:'Classic T-shirt',color:'Blue',price:24,sizes:['S','M','L']},
 {id:2,name:'Classic T-shirt',color:'Red',price:22,sizes:['S','M','L','XL']},
 {id:3,name:'Organic T-shirt',color:'Blue',price:19,sizes:['M','L']},
 {id:4,name:'Hoodie',color:'Blue',price:49,sizes:['M','L']},
 {id:5,name:'Organic T-shirt',color:'Green',price:18,sizes:['S','M']},
 {id:6,name:'Premium T-shirt',color:'Blue',price:35,sizes:['S','M','L']},
 {id:7,name:'Rain Jacket',color:'Yellow',price:89,sizes:['M','L']},
 {id:8,name:'Socks (3 pack)',color:'Black',price:12,sizes:['One size']},
];
const cart=()=>JSON.parse(localStorage.cart||'[]');
const setCart=c=>{localStorage.cart=JSON.stringify(c);document.querySelectorAll('.cartCount').forEach(e=>e.textContent=c.reduce((a,b)=>a+b.qty,0))};
const nav=()=>`<nav><a href="shop.html">All products</a><a href="cart.html">Cart (<span class="cartCount">${cart().reduce((a,b)=>a+b.qty,0)}</span>)</a><a href="help.html" target="_blank">Help</a></nav>`;
