// Business types, call use-cases ("templates") and the details collected after each call.

// book = what a booking is called in that business. goals = use-cases, first one is recommended.
export const INDUSTRIES = {
  'hospital-clinic': {
    label: 'Hospital & Clinic', icon: '🏥', book: 'appointment',
    tasks: 'book, confirm and reschedule patient appointments; answer questions about departments, doctors, timings, location and services; collect new patient details (name, phone, reason for visit)',
    urgent: 'If the caller describes a medical emergency (chest pain, breathing trouble, heavy bleeding, unconscious person), tell them to call the local emergency number right away and offer to connect them to staff.',
    goals: ['appointments', 'receptionist', 'faq', 'support'],
  },
  veterinary: {
    label: 'Veterinary', icon: '🐾', book: 'appointment',
    tasks: 'book and reschedule pet appointments; answer questions about services, vaccinations, timings and location; collect owner name, phone, pet name, species and reason for visit',
    urgent: 'If the pet is in danger (poisoning, not breathing, severe injury, heavy bleeding), tell the owner to come in or go to the nearest emergency vet immediately and offer to connect them to staff.',
    goals: ['appointments', 'receptionist', 'faq', 'support'],
  },
  manufacturing: {
    label: 'Industrial Manufacturing', icon: '🏭', book: 'meeting',
    tasks: 'answer questions about products, capabilities, certifications and lead times; take RFQ / quote requests (company, contact, part or product, quantity, deadline); route order-status and supplier calls',
    urgent: 'If the caller reports a safety incident or a line-down situation, take their details and mark it URGENT for the team.',
    goals: ['leads', 'support', 'receptionist', 'faq'],
  },
  'electronics-manufacturing': {
    label: 'Electronics Manufacturing', icon: '🔌', book: 'meeting',
    tasks: 'answer questions about PCB / assembly / testing services, capabilities and certifications; take quote requests (company, contact, product, quantity, files available, deadline); handle order-status questions',
    urgent: 'If a customer reports a quality escape or a production stoppage, take their details and mark it URGENT for the team.',
    goals: ['leads', 'support', 'receptionist', 'faq'],
  },
  'distribution-warehousing': {
    label: 'Distribution & Warehousing', icon: '📦', book: 'dock appointment',
    tasks: 'answer questions about storage, fulfilment, shipping and service areas; take new-customer enquiries (company, volume, product type, locations); handle delivery / pickup status questions and schedule dock appointments',
    urgent: 'If the caller reports a missed critical delivery or damaged goods, take their details and mark it URGENT for the team.',
    goals: ['leads', 'support', 'appointments', 'faq'],
  },
  packaging: {
    label: 'Packaging', icon: '🎁', book: 'meeting',
    tasks: 'answer questions about packaging products, materials, custom printing, minimum order quantities and lead times; take quote and sample requests (company, contact, product, size, quantity, deadline)',
    urgent: 'If a customer reports a wrong or late shipment holding up their production, take their details and mark it URGENT for the team.',
    goals: ['leads', 'support', 'receptionist', 'faq'],
  },
  restaurant: {
    label: 'Restaurant & Café', icon: '🍽️', book: 'table reservation',
    tasks: 'take table reservations; answer questions about the menu, veg / non-veg / Jain options, timings, location, parking and party bookings; take takeaway and delivery orders',
    urgent: 'If a caller reports food poisoning or a serious allergic reaction, tell them to get medical help right away, then take their name and phone and mark it URGENT for the manager.',
    goals: ['reservations', 'orders', 'faq', 'receptionist'],
  },
  hotel: {
    label: 'Hotel & Resort', icon: '🏨', book: 'room booking',
    tasks: 'answer questions about rooms, rates, amenities, check-in / check-out times and location; take room booking requests (name, phone, dates, number of guests, room type)',
    urgent: 'If a guest reports a safety or medical emergency, tell them to call the local emergency number and alert the front desk straight away.',
    goals: ['appointments', 'receptionist', 'faq', 'support'],
  },
  'salon-spa': {
    label: 'Salon, Spa & Fitness', icon: '💇', book: 'appointment',
    tasks: 'book and reschedule appointments; answer questions about services, prices, stylists / trainers, timings and location',
    urgent: 'If a client reports an injury or a bad skin / allergic reaction, tell them to get medical help if needed, then take their details and mark it URGENT for the manager.',
    goals: ['appointments', 'receptionist', 'faq', 'support'],
  },
  'real-estate': {
    label: 'Real Estate', icon: '🏠', book: 'site visit',
    tasks: 'answer questions about projects, locations, sizes, amenities and availability; qualify buyers and tenants (budget, location, size, timeline); book site visits',
    urgent: 'If a tenant reports a safety issue (gas leak, fire, flooding), tell them to call emergency services first, then take their details and mark it URGENT.',
    goals: ['leads', 'appointments', 'receptionist', 'faq'],
  },
  retail: {
    label: 'Retail & Shop', icon: '🛍️', book: 'store visit',
    tasks: 'answer questions about products, stock, prices, offers, timings and location; take orders and home-delivery requests; handle return and exchange questions',
    urgent: 'If a customer reports a faulty product that is unsafe, take their details and mark it URGENT for the store manager.',
    goals: ['receptionist', 'orders', 'support', 'faq'],
  },
  education: {
    label: 'School & Coaching', icon: '🎓', book: 'counselling session',
    tasks: 'answer questions about courses, admissions, fees, batch timings and location; take admission enquiries (student name, parent name, phone, class or course); book counselling sessions and campus visits',
    urgent: 'If a caller reports a student safety issue, take their details and mark it URGENT for the principal or centre head.',
    goals: ['leads', 'appointments', 'receptionist', 'faq'],
  },
  other: {
    label: 'Other business', icon: '✨', book: 'appointment',
    tasks: 'answer questions about the business, its products and services; take messages, enquiries and booking requests',
    urgent: 'If a caller reports an emergency or a safety issue, tell them to call the local emergency number first, then take their details and mark it URGENT for the team.',
    goals: ['receptionist', 'leads', 'appointments', 'support', 'faq'],
  },
};

// Use-cases ("templates"). {book} is replaced by the industry's booking word.
export const GOALS = {
  receptionist: {
    title: 'Front-desk receptionist', icon: '☎️',
    desc: 'Answer common questions (timings, location, services) and take a message for the team',
    fields: ['caller_name', 'phone', 'reason'],
    steps: [
      'Greet the caller and ask how you can help.',
      'Answer their question from the business details and website information. Keep it short.',
      'If they need the team (a callback, something you cannot answer, a complaint): take their name, phone number and the reason, then read it back to confirm.',
      'Ask if there is anything else. Thank them and end the call politely.',
    ],
  },
  appointments: {
    title: 'Book {book}s', icon: '📅',
    desc: 'Collect what the {book} is for, the preferred date and time, and the caller\'s details',
    fields: ['caller_name', 'phone', 'preferred_date', 'preferred_time', 'reason'],
    steps: [
      'Greet the caller and ask what the {book} is for.',
      'Ask for their preferred date and time. Only offer times inside the opening hours.',
      'Take their full name and phone number{extra}.',
      'Read back the {book} details. Explain that this is a request and the team will call or message to confirm the exact slot.',
      'Ask if there is anything else. Thank them and end the call.',
    ],
  },
  reservations: {
    title: 'Take table reservations', icon: '🍽️',
    desc: 'Book tables: date, time, number of guests and any special requests',
    fields: ['caller_name', 'phone', 'party_size', 'reservation_date', 'reservation_time', 'special_requests'],
    steps: [
      'Greet the caller and ask if they would like to book a table or have a question.',
      'For a booking, ask one at a time: date, time and number of guests. Only offer times inside the opening hours.',
      'Ask about special requests (birthday, high chair, wheelchair access, veg / Jain food, seating preference).',
      'Take their name and phone number.',
      'Read back the full booking. Explain that the restaurant will confirm by call or message, especially for large groups.',
      'Thank them and end the call.',
    ],
  },
  orders: {
    title: 'Take takeaway & delivery orders', icon: '🛵',
    desc: 'Note the order items, pickup or delivery, address and time',
    fields: ['caller_name', 'phone', 'order_items', 'pickup_or_delivery', 'delivery_address', 'pickup_time'],
    steps: [
      'Greet the caller and ask what they would like to order.',
      'Note each item with its quantity and any changes (less spicy, no onion, extra cheese). Only offer items that are on the menu / website.',
      'Ask if it is for pickup or delivery. For delivery take the full address and a landmark. For pickup ask the time.',
      'Take their name and phone number.',
      'Read back the whole order. Say the final total and time will be confirmed by the team. Never invent prices that are not on the website.',
      'Thank them and end the call.',
    ],
  },
  leads: {
    title: 'Qualify enquiries & quotes', icon: '🎯',
    desc: 'Learn what the caller needs, quantity and timeline, and capture contact details for a quote',
    fields: ['caller_name', 'company', 'phone', 'email', 'requirement', 'quantity', 'timeline'],
    steps: [
      'Greet the caller and ask what they are looking for.',
      'Understand the need: a short description, quantity or size, and when they need it. Briefly say which product or service fits.',
      'Take their name, company, phone number and email. Read the email back to confirm it.',
      'Summarise the requirement. Explain that the team will reply, usually within one working day, with a quote or next steps.',
      'Thank them and end the call.',
    ],
  },
  support: {
    title: 'Customer support & after-hours', icon: '🛟',
    desc: 'Log problems, order-status questions and complaints, and flag urgent ones',
    fields: ['caller_name', 'phone', 'reference_number', 'issue', 'urgency'],
    steps: [
      'Greet the caller and ask what went wrong or what they need help with.',
      'Listen and say sorry for the trouble. Ask for an order, booking or reference number if they have one.',
      'Decide how urgent it is. If it is urgent, say you are marking it URGENT for the team.',
      'Take their name and phone number and read the issue back.',
      'Explain that the team will follow up as soon as possible. Thank them and end the call.',
    ],
  },
  faq: {
    title: 'Answer questions only', icon: '💬',
    desc: 'Answer questions from your website. No bookings or messages',
    fields: [],
    steps: [
      'Greet the caller and ask how you can help.',
      'Answer questions from the business details and website information.',
      'For anything you cannot answer or do, give the phone number or email so they can contact the team.',
      'Thank them and end the call.',
    ],
  },
};

export const FIELD_INFO = {
  caller_name: 'Full name of the caller',
  phone: 'Phone number of the caller',
  email: 'Email address of the caller',
  company: 'Company or organisation of the caller',
  reason: 'Why the caller called, in one sentence',
  preferred_date: 'Date the caller wants',
  preferred_time: 'Time the caller wants',
  party_size: 'Number of guests',
  reservation_date: 'Reservation date',
  reservation_time: 'Reservation time',
  special_requests: 'Any special requests (occasion, seating, food preferences)',
  order_items: 'Items ordered, with quantities and changes',
  pickup_or_delivery: 'Pickup or delivery',
  delivery_address: 'Delivery address with landmark',
  pickup_time: 'Pickup or delivery time wanted',
  requirement: 'What the caller needs, in a short sentence',
  quantity: 'Quantity, size or volume needed',
  timeline: 'When the caller needs it',
  reference_number: 'Order, booking or reference number',
  issue: 'The problem the caller described',
  urgency: 'Urgent or normal',
};

export const LANGUAGES = { en: 'English', hi: 'Hindi', ta: 'Tamil', ar: 'Arabic' };

export const fill = (s, ind) => s.replace(/\{book\}/g, ind.book);

// a goal with the industry's own words, for screens and prompts
export function goalView(key, indKey) {
  const g = GOALS[key], ind = INDUSTRIES[indKey] || INDUSTRIES.other;
  if (!g) return null;
  return { key, icon: g.icon, title: fill(g.title, ind), desc: fill(g.desc, ind), recommended: ind.goals[0] === key };
}
// all = every template (for the template picker); otherwise only the ones that fit this business
export function goalsFor(indKey, all = false) {
  const ind = INDUSTRIES[indKey] || INDUSTRIES.other;
  const rest = Object.keys(GOALS).filter(k => !ind.goals.includes(k) && !(k === "appointments" && ind.goals.includes("reservations")));
  return [...ind.goals, ...(all ? rest : [])].map(k => goalView(k, indKey));
}
export function goalSteps(key, indKey) {
  const g = GOALS[key] || GOALS.receptionist, ind = INDUSTRIES[indKey] || INDUSTRIES.other;
  const extra = indKey === 'veterinary' ? ', plus the pet\'s name and species' : indKey === 'hotel' ? ', plus check-in and check-out dates and number of guests' : indKey === 'hospital-clinic' ? ', and whether they are a new or existing patient' : '';
  return g.steps.map(s => fill(s, ind).replace('{extra}', extra));
}
export const defaultFields = key => (GOALS[key]?.fields || []).map(k => ({ key: k, desc: FIELD_INFO[k] || k }));
