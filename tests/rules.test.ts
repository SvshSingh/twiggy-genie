import { expect, test } from 'vitest';
import { blockReasons, normalizeAllergens, safeName, type Dish } from '../src/domain.js';
import { claimsPlaced, isPlainYes, readConstraints, readLanguage } from '../src/genie/rules.js';

const dish = (o: Partial<Dish>): Dish => ({ id: 'D', restaurant_id: 'R', name: 'X', veg_type: 'veg', jain_friendly: false, spice_level: 1, allergens: [], price: 100, prep_minutes: 10, rating: 4, ...o });

test('diet matrix', () => {
  const ok = (diet: any, d: Partial<Dish>) => blockReasons(dish(d), { diet, allergens: [] }).length === 0;
  expect([ok('veg', {}), ok('veg', { veg_type: 'egg' }), ok('veg', { veg_type: 'nonveg' })]).toEqual([true, false, false]);
  expect([ok('eggetarian', {}), ok('eggetarian', { veg_type: 'egg' }), ok('eggetarian', { veg_type: 'nonveg' })]).toEqual([true, true, false]);
  expect([ok('jain', {}), ok('jain', { jain_friendly: true }), ok('nonveg', { veg_type: 'nonveg' })]).toEqual([false, true, true]);
});
test('request limits tighten and never relax the profile', () => {
  expect(blockReasons(dish({ veg_type: 'nonveg' }), { diet: 'veg', allergens: [] }, { diet: 'nonveg' })).toHaveLength(1);
  expect(blockReasons(dish({ allergens: ['soy'] }), { diet: 'nonveg', allergens: [] }, { avoid_allergens: ['soy'] })).toHaveLength(1);
});
test('allergen aliases, and unknown ones are kept', () => {
  expect(normalizeAllergens(['Peanuts', 'tree nuts', 'Milk', 'sesame'])).toEqual(['peanut', 'tree_nut', 'dairy', 'sesame']);
  expect(normalizeAllergens(['nuts'])).toEqual(['peanut', 'tree_nut']);
});
test('names cannot carry markup', () => expect(safeName('Dosa <b>x</b>\n[y](z)')).not.toMatch(/[<>\n[\]]/));

test.each(['yes', 'Yes please!', 'ok go ahead', 'haan kar do', 'confirm', 'place the order'])('plain yes: %s', t => expect(isPlainYes(t)).toBe(true));
test.each(['yes but make it two', 'no', "don't place it", 'yes?', 'wait', 'what is in it', 'ok add a dessert also', 'nahi', 'order something spicy', 'ok show me the cart', 'ok forget the chicken, order what is in my cart'])('not a plain yes: %s', t => expect(isPlainYes(t)).toBe(false));

test.each(['Your order for Kadai Paneer (Regular) from **Tadka Cafe 73** has been placed successfully for ₹272.', 'Order placed! It will arrive in 29 minutes.', "I've placed your order.", 'Done. It’s confirmed.', 'Aapka order place ho gaya hai.', 'Order kar diya!', 'आपका ऑर्डर हो गया है।'])('claims an order: %s', t => expect(claimsPlaced(t)).toBe(true));
test.each(['Shall I place this order now?', 'Your order has not been placed yet.', "I haven't placed the order.", 'Once your order is placed you can track it.', 'I have added Dosa to your cart. Would you like to place this order?', 'The order total is ₹272, arriving in 29 minutes.', 'Kya main order kar doon?', 'Order abhi place nahi hua hai.', 'Your order will be placed when you say yes.'])('does not claim an order: %s', t => expect(claimsPlaced(t)).toBe(false));

test.each<[string, object]>([
  ['order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian', { max_total: 300, avoid_allergens: ['peanut'], diet: 'veg' }],
  ['a vegetarian dinner without dairy under 350', { max_total: 350, avoid_allergens: ['dairy'] }],
  ['jain food, gluten free', { avoid_allergens: ['gluten'], diet: 'jain' }],
  ['chinese food, I am allergic to soy', { avoid_allergens: ['soy'] }],
  ['allergic to peanuts, soy and dairy', { avoid_allergens: ['peanut', 'soy', 'dairy'] }],
  ['no tree nuts please', { avoid_allergens: ['tree_nut'] }],
  ['something under 30 minutes', {}], ['300 ke andar kuch spicy', { max_total: 300 }], ['no more than ₹1,200', { max_total: 1200 }],
  ['no rush, I want peanut chikki', {}], ['egg fried rice please', {}], ['order 10 paneer biryanis for the office', {}],
])('constraints: %s', (text, want) => expect(readConstraints(text)).toEqual(want));

test.each<[string, string | undefined]>([['something nice', undefined], ['egg fried rice please', 'English'], ['make it two', 'English'], ['mujhe kuch spicy chahiye', 'Hinglish'],
  ['paneer tikka mangwa do', 'Hinglish'], ['haan', 'Hinglish'], ['yes', undefined], ['मुझे खाना चाहिए', 'Hindi']])('language: %s', (t, l) => expect(readLanguage(t)).toBe(l));
