import * as firebase from "firebase";
import "firebase/firestore";
import "firebase/functions";
import firebaseConfig from "./firebaseConfig";

// Initialize Firebase
firebase.initializeApp(firebaseConfig);

const db = firebase.firestore();

// Cloud Functions. The region must match setGlobalOptions in functions/index.js.
const functions = firebase
  .app()
  .functions(process.env.REACT_APP_FIREBASE_FUNCTIONS_REGION || "asia-southeast1");
// Development only: `npm run build` reads .env.local too, and a production bundle
// pointing at localhost would break every order on the live site.
if (process.env.NODE_ENV === "development" && process.env.REACT_APP_FUNCTIONS_EMULATOR_URL) {
  functions.useFunctionsEmulator(process.env.REACT_APP_FUNCTIONS_EMULATOR_URL);
}

// Every change to an order is made by the server; the browser only reads orders.
async function callServer(name, data) {
  const result = await functions.httpsCallable(name)(data);
  return result.data;
}

// The server prices the basket from the menu and holds the card.
function createPaymentIntent(restaurantId, cartItemsList) {
  return callServer("createPaymentIntent", {
    restaurantId,
    itemIds: cartItemsList.map((item) => item.id),
  });
}

// After checkout: brings the order up to date with the payment.
function checkPayment(orderId) {
  return callServer("checkPayment", { orderId });
}

// Before the restaurant accepts: releases the hold on the card.
function cancelOrder(orderId) {
  return callServer("cancelOrder", { orderId });
}

// The restaurant's steps. Accepting is what charges the customer's card.
function advanceOrder(orderId, status) {
  return callServer("advanceOrder", { orderId, status });
}

// A review of a collected order; the server also counts the rating.
function submitReview(orderId, review, rating) {
  return callServer("submitReview", { orderId, review, rating });
}

function updateUserProfile(userDetails) {
  return new Promise((resolve, reject) => {
    const {
      userUid,
      userName,
      userEmail,
      userPassword,
      userCity,
      userCountry,
      userGender,
      userAge,
      userProfileImage,  // This should be a File object if updating the image
      isRestaurant,
      typeOfFood,
      restaurantDescription,
      userFavorites,
    } = userDetails;

    // Authenticate first to ensure that only the current logged-in user can update their profile
    const user = firebase.auth().currentUser;
    if (!user || user.uid !== userUid) {
      reject("Unauthorized to update profile");
      return;
    }

    // Handling image upload if a new image is provided
    if (userProfileImage && userProfileImage instanceof File) {
      const storageRef = firebase.storage().ref().child(`userProfileImage/${userUid}/` + userProfileImage.name);
      storageRef.put(userProfileImage).then((snapshot) => {
        snapshot.ref.getDownloadURL().then((downloadURL) => {
          updateUserDetailsInFirestore(userUid, { ...userDetails, userProfileImageUrl: downloadURL })
            .then(resolve)
            .catch(reject);
        }).catch(error => reject("Failed to get download URL: " + error.message));
      }).catch(error => reject("Image upload failed: " + error.message));
    } else {
      // Update details directly if no image upload is needed
      updateUserDetailsInFirestore(userUid, userDetails)
        .then(resolve)
        .catch(reject);
    }
  });
}

function updateUserDetailsInFirestore(userUid, userDetails) {
  const { userPassword, ...safeDetails } = userDetails; // belongs in Auth, not Firestore
  return db.collection("users").doc(userUid).update(safeDetails);
}


function signUp(userDetails) {
  return new Promise((resolve, reject) => {
    // the password goes to Firebase Auth below and is never stored in the profile
    const {
      userName,
      userEmail,
      userCity,
      userCountry,
      userGender,
      userAge,
      userProfileImage,
      isRestaurant,
      typeOfFood,
      restaurantDescription,
      userFavorites, // Add favourites array to userDetails
    } = userDetails;
    firebase
      .auth()
      .createUserWithEmailAndPassword(
        userDetails.userEmail,
        userDetails.userPassword
      )
      .then((success) => {
        let user = firebase.auth().currentUser;
        var uid;
        if (user != null) {
          uid = user.uid;
        }
        firebase
          .storage()
          .ref()
          .child(`userProfileImage/${uid}/` + userProfileImage.name)
          .put(userProfileImage)
          .then((url) => {
            url.ref
              .getDownloadURL()
              .then((success) => {
                const userProfileImageUrl = success;
                console.log(userProfileImageUrl);
                const userDetailsForDb = {
                  userName: userName,
                  userEmail: userEmail,
                  userCity: userCity,
                  userCountry: userCountry,
                  userGender: userGender,
                  userAge: userAge,
                  userUid: uid,
                  isRestaurant: isRestaurant,
                  userProfileImageUrl: userProfileImageUrl,
                  typeOfFood: typeOfFood,
                  restaurantDescription: restaurantDescription,
                  userFavorites: userFavorites, // Include favourites array in userDetailsForDb
                };
                db.collection("users")
                  .doc(uid)
                  .set(userDetailsForDb)
                  .then((docRef) => {
                    // console.log("Document written with ID: ", docRef.id);
                    if (userDetailsForDb.isRestaurant) {
                      userDetails.propsHistory.push("/order-requests");
                      resolve(userDetailsForDb);
                    } else {
                      userDetails.propsHistory.push("/");
                      resolve(userDetailsForDb);
                    }
                  })
                  .catch(function (error) {
                    console.error("Error adding document: ", error);
                    reject(error);
                  });
              })
              .catch((error) => {
                // Handle Errors here.
                let errorMessage = error.message;
                console.log("Error in getDownloadURL function", errorMessage);
                reject(errorMessage);
              });
          })
          .catch((error) => {
            // Handle Errors here.
            let errorMessage = error.message;
            console.log("Error in Image Uploading", errorMessage);
            reject(errorMessage);
          });
      })
      .catch((error) => {
        var errorMessage = error.message;
        console.log("Error in Authentication", errorMessage);
        reject(errorMessage);
      });
  });
}

function logIn(userLoginDetails) {
  return new Promise((resolve, reject) => {
    const { userLoginEmail, userLoginPassword } = userLoginDetails;
    firebase
      .auth()
      .signInWithEmailAndPassword(userLoginEmail, userLoginPassword)
      .then((success) => {
        db.collection("users")
          .doc(success.user.uid)
          .get()
          .then((snapshot) => {
            if (snapshot.data().isRestaurant) {
              userLoginDetails.propsHistory.push("/order-requests");
              resolve(success);
            } else {
              userLoginDetails.propsHistory.push("/");
              resolve(success);
            }
          });
      })
      .catch((error) => {
        // Provide a more user-friendly error message
        reject("Invalid username or password. Please try again.");
      });
  });
}

function addItem(itemDetails) {
  const { itemTitle, itemIngredients, itemPrice, itemImage, chooseItemType } =
    itemDetails;
  return new Promise((resolve, reject) => {
    let user = firebase.auth().currentUser;
    var uid;
    if (user != null) {
      uid = user.uid;
    }
    firebase
      .storage()
      .ref()
      .child(`itemImage/${uid}/` + itemImage.name)
      .put(itemImage)
      .then((url) => {
        url.ref
          .getDownloadURL()
          .then((success) => {
            const itemImageUrl = success;
            console.log(itemImageUrl);
            const itemDetailsForDb = {
              itemTitle: itemTitle,
              itemIngredients: itemIngredients,
              itemPrice: itemPrice,
              itemImageUrl: itemImageUrl,
              chooseItemType: chooseItemType,
              availability : true,
              // userUid: uid,
            };
            db.collection("users")
              .doc(uid)
              .collection("menuItems")
              .add(itemDetailsForDb)
              .then((docRef) => {
                // console.log("Document written with ID: ", docRef.id);
                // itemDetails.propsHistory.push("/my-foods");
                resolve("Successfully added food item");
              })
              .catch(function (error) {
                let errorMessage = error.message;
                reject(errorMessage);
                // console.error("Error adding document: ", error);
              });
          })
          .catch((error) => {
            // Handle Errors here.
            let errorMessage = error.message;
            console.log("Error in getDownloadURL function", errorMessage);
            reject(errorMessage);
          });
      })
      .catch((error) => {
        // Handle Errors here.
        let errorCode = error.code;
        let errorMessage = error.message;
        console.log("Error in Image Uploading", errorMessage);
        reject(errorMessage);
      });
  });
}

function orderNow(cartItemsList, totalPrice, resDetails, userDetails, history) {
  return new Promise((resolve, reject) => {
    let user = firebase.auth().currentUser;
    var uid;
    if (user != null) {
      uid = user.uid;
    }
    //changes made -e
    // Destructure 'id' out and collect the rest of the properties into 'resDetailsWithoutId'
    const { id, ...resDetailsWithoutId } = resDetails;

    const myOrder = {
      itemsList: cartItemsList,
      totalPrice: totalPrice,
      status: "PENDING",
      //changes made -e
      ...resDetailsWithoutId, // Spread the rest of the resDetails properties
      customerId: uid,
      restaurantId: resDetails.id,
    };

    const orderRequest = {
      itemsList: cartItemsList,
      totalPrice: totalPrice,
      status: "PENDING",
      ...userDetails,
      //changes made -e
      customerId: uid,
      restaurantId: resDetails.id,
    };

    // console.log("myOrder => ", myOrder)
    // console.log("orderRequest => ", orderRequest)
    db.collection("users")
      .doc(uid)
      .collection("myOrder")
      .add(myOrder)
      .then((docRef) => {
        // console.log(docRef.id)
        db.collection("users")
          .doc(resDetails.id)
          .collection("orderRequest")
          .doc(docRef.id)
          .set(orderRequest)
          .then((docRef) => {
            // console.log("Document written with ID: ", docRef.id);
            resolve("Successfully ordered");
            // history.push("/my-orders");
          })
          .catch(function (error) {
            console.error("Error adding document: ", error.message);
            reject(error.message);
          });
      })
      .catch(function (error) {
        console.error("Error adding document: ", error.message);
        reject(error.message);
      });
  });
}

export default firebase;
export {
  signUp,
  logIn,
  addItem,
  orderNow,
  updateUserProfile,
  createPaymentIntent,
  checkPayment,
  cancelOrder,
  advanceOrder,
  submitReview,
};
